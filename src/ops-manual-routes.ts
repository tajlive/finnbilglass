/** Staff authenticated routes for the manual offer -> order workflow.
 * All writes fail closed until the staging flag and reviewed D1 migration exist.
 */
import type { Env } from './types';
import { verifyManualOpsStaff, validManualWriteOrigin } from './ops-manual-access';
import { recogniseInvitedStaff } from './ops-staff';
import { recordCustomerAcceptance, createOrderFromAcceptedOffer, recordPortalPaymentLink } from './ops-manual-order';
import { sendQueuedOffer, reconcileOfferSend, type OfferForSend } from './ops-offer-outbox';
import { validateManualOfferPayload } from './ops-offer-validation';
import { checkVoiceOfferGate, getVoiceOfferState, approveVoiceInquiry, voiceApprovalErrorHttp } from './voice';

type Row = Record<string, unknown>;
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const id=()=>crypto.randomUUID().replace(/-/g,'');
async function body(request:Request):Promise<Row|null>{try{const v=await request.json();return v&&typeof v==='object'&&!Array.isArray(v)?v as Row:null}catch{return null}}

export async function handleOpsManualRoute(request:Request,env:Env):Promise<Response>{
  const path=new URL(request.url).pathname;
  if(env.OPS_MANUAL_ORDERS_ENABLED!=='true'||env.OPS_STAFF_PORTAL_ENABLED!=='true'||!['staging','production'].includes(env.ENVIRONMENT))return json({ok:false,error:'IKKE_AKTIVERT'},404);
  const verified=await verifyManualOpsStaff(request,env),token=request.headers.get('Cf-Access-Jwt-Assertion');
  if(!verified||!token)return json({ok:false,error:'INNLOGGING_PAKREVD'},401);
  let staff;try{staff=await recogniseInvitedStaff(env.FINNBILGLASS_DB,verified,token)}catch{return json({ok:false,error:'ANSATTTILGANG_IKKE_KLAR'},503)}
  if(!staff||!['ADMIN','OPERATOR'].includes(staff.role))return json({ok:false,error:'IKKE_TILLATT'},403);
  if(request.method==='GET'&&/^\/api\/ops\/manual\/inquiries\/\d+\/(offers|orders)$/.test(path)){
    const inquiryId=Number(path.split('/')[5]);
    const inquiry=await env.FINNBILGLASS_DB.prepare('SELECT id FROM beta_inquiries WHERE id=?').bind(inquiryId).first();
    if(!inquiry)return json({ok:false,error:'SAK_IKKE_FUNNET'},404);
    try{
      const offers=await env.FINNBILGLASS_DB.prepare('SELECT * FROM ops_manual_offers WHERE inquiry_id=? ORDER BY version DESC').bind(inquiryId).all();
      const orders=await env.FINNBILGLASS_DB.prepare('SELECT * FROM ops_manual_orders WHERE inquiry_id=?').bind(inquiryId).all();
      const sendQueue=await env.FINNBILGLASS_DB.prepare("SELECT offer_id,status,provider_message_id,last_error,send_started_at,updated_at FROM ops_offer_outbox WHERE inquiry_id=? ORDER BY created_at DESC").bind(inquiryId).all();
      return json({ok:true,offers:offers.results||[],orders:orders.results||[],sendQueue:sendQueue.results||[],voice:await getVoiceOfferState(env.FINNBILGLASS_DB,inquiryId)});
    }catch{return json({ok:false,error:'MANUELL_ORDRE_MIGRASJON_MANGLER'},503)}
  }
  if(request.method!=='POST'||!validManualWriteOrigin(request))return json({ok:false,error:'UGYLDIG_FORESPORSEL'},403);
  const payload=await body(request);if(!payload)return json({ok:false,error:'UGYLDIG_JSON'},400);
  const voiceApproval=/^\/api\/ops\/manual\/inquiries\/(\d+)\/voice-approval$/.exec(path);
  if(voiceApproval){
    // Eneste vei til HUMAN_VERIFIED: staff er verifisert over (Cloudflare
    // Access + ansattregister); actor kommer aldri fra body. AI-verktøyene
    // har ingen rute hit.
    const result=await approveVoiceInquiry(env.FINNBILGLASS_DB,Number(voiceApproval[1]),{actorEmail:staff.email,manualRegistrationCheckConfirmed:payload.manualRegistrationCheckConfirmed,reason:payload.reason});
    if(result.ok)return json({ok:true,voice:result.state});
    // Presis feil, ikke én statisk 409: 400 manglende sjekk/begrunnelse,
    // 404 ukjent sak, 503 utilgjengelig verifisering, 409 konflikt/ikke-telefon.
    const feil=voiceApprovalErrorHttp(result.error);
    return json({ok:false,error:result.error,message:feil.message},feil.status);
  }
  const create=/^\/api\/ops\/manual\/inquiries\/(\d+)\/offers$/.exec(path);
  if(create){
    const inquiryId=Number(create[1]);
    const validated=validateManualOfferPayload(payload);
    if(!validated.ok)return json({ok:false,error:'TILBUDSFELT_UGYLDIG',field:validated.field,message:validated.message},400);
    const {sku,evidence,total,delivery,equipment}=validated;
    const inquiry=await env.FINNBILGLASS_DB.prepare('SELECT id FROM beta_inquiries WHERE id=?').bind(inquiryId).first();if(!inquiry)return json({ok:false,error:'SAK_IKKE_FUNNET'},404);
    // Alle telefonsaker: ingen tilbudsopprettelse uten forutgående dokumentert
    // menneskelig OPS-godkjenning (src/voice.ts, fail closed). Ikke-telefon er uendret.
    const voiceGate=await checkVoiceOfferGate(env.FINNBILGLASS_DB,inquiryId);
    if(!voiceGate.allowed)return json({ok:false,error:voiceGate.error,message:'Telefonsaken mangler menneskelig godkjenning. Sjekk reg.nr. manuelt og godkjenn saken i OPS før tilbud.'},409);
    const offerId=id(),now=Date.now();
    try{
      const version=await env.FINNBILGLASS_DB.prepare('SELECT COALESCE(MAX(version),0)+1 AS version FROM ops_manual_offers WHERE inquiry_id=?').bind(inquiryId).first<{version:number}>();
      const createOffer=env.FINNBILGLASS_DB.prepare("INSERT INTO ops_manual_offers(offer_id,inquiry_id,version,sku,fitment_evidence_ref,equipment_json,total_minor,currency,delivery_note,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,'NOK',?,'DRAFT',?,?)").bind(offerId,inquiryId,version?.version||1,sku,evidence,equipment,total,delivery,staff.email,now);
      const audit=env.FINNBILGLASS_DB.prepare(
        "INSERT INTO ops_staff_activity(event_id,actor_email,action,subject_type,subject_id,created_at,details_json) " +
        "SELECT ?,?,'OFFER_CREATED','OFFER',?,?,? WHERE changes() = 1"
      ).bind('audit-offer-created-'+offerId,staff.email,offerId,now,JSON.stringify(voiceGate.auditDetails));
      await env.FINNBILGLASS_DB.batch([createOffer,audit]);
      return json({ok:true,offerId,version:version?.version||1,status:'DRAFT'},201);
    }catch{return json({ok:false,error:'TILBUD_KUNNE_IKKE_LAGRES'},503)}
  }
  const send=/^\/api\/ops\/manual\/offers\/([A-Za-z0-9_-]{8,100})\/send$/.exec(path);
  if(send){
    const offer=await env.FINNBILGLASS_DB.prepare('SELECT o.*,i.navn,i.kontakt FROM ops_manual_offers o JOIN beta_inquiries i ON i.id=o.inquiry_id WHERE o.offer_id=?').bind(send[1]).first<OfferForSend>();
    if(!offer)return json({ok:false,error:'TILBUD_IKKE_FUNNET'},404);
    try{
      const result=await sendQueuedOffer(env,offer,staff.email);
      return json({offerId:send[1],...result},result.ok?200:result.requiresReview?409:400);
    }catch{return json({ok:false,error:'TILBUDSKOE_UTILGJENGELIG_ELLER_SENDT_UAVSTEMT',requiresReview:true},503)}
  }
  // Reconciliation may only be performed by an admin after locating the actual
  // Resend message ID. This endpoint verifies it with Resend via GET; never resends.
  const reconcile=/^\/api\/ops\/manual\/offers\/([A-Za-z0-9_-]{8,100})\/reconcile$/.exec(path);
  if(reconcile){
    if(staff.role!=='ADMIN')return json({ok:false,error:'KREVER_ADMIN'},403);
    const providerId=typeof payload.providerMessageId==='string'?payload.providerMessageId.trim():'';
    try{
      const result=await reconcileOfferSend(env,reconcile[1],staff.email,providerId);
      return json({offerId:reconcile[1],...result},result.ok?200:409);
    }catch{return json({ok:false,error:'AVSTEMMING_MA_KONTROLLERES_MANUELT'},503)}
  }
  const accept=/^\/api\/ops\/manual\/offers\/([A-Za-z0-9_-]{8,100})\/accept$/.exec(path);
  if(accept){
    const at=Number(payload.acceptedAt)||Date.now();
    try{const result=await recordCustomerAcceptance(env.FINNBILGLASS_DB,{offerId:accept[1],actor:staff.email,acceptedAt:at,channel:payload.channel as 'EMAIL'|'PHONE'|'WRITTEN',evidenceReference:String(payload.evidenceReference||''),audit:true});return json({ok:true,...result})}catch(e){return json({ok:false,error:e instanceof Error?e.message:'AKSEPT_FEILET'},409)}
  }
  const order=/^\/api\/ops\/manual\/offers\/([A-Za-z0-9_-]{8,100})\/order$/.exec(path);
  if(order){try{const result=await createOrderFromAcceptedOffer(env.FINNBILGLASS_DB,{offerId:order[1],orderId:String(payload.orderId||id()),actor:staff.email,createdAt:Date.now(),audit:true});return json({ok:true,...result},result.created?201:200)}catch(e){return json({ok:false,error:e instanceof Error?e.message:'ORDRE_FEILET'},409)}}
  const link=/^\/api\/ops\/manual\/orders\/([A-Za-z0-9_-]{8,100})\/payment-link$/.exec(path);
  if(link){try{const recorded=await recordPortalPaymentLink(env.FINNBILGLASS_DB,{orderId:link[1],reference:String(payload.reference||''),sentAt:Number(payload.sentAt)||Date.now(),actor:staff.email,audit:true});return json({ok:recorded,recorded},recorded?200:409)}catch(e){return json({ok:false,error:e instanceof Error?e.message:'LENKE_FEILET'},409)}}
  return json({ok:false,error:'IKKE_FUNNET'},404);
}
