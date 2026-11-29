import express,{type Request,type Response,type NextFunction} from 'express';
import type pg from 'pg';
import { createHmac,randomInt,randomUUID,timingSafeEqual } from 'node:crypto';
import { connect as netConnect,type Socket } from 'node:net';
import { connect as tlsConnect,type TLSSocket } from 'node:tls';
import type { Config } from '../config.js';
import { authenticateKey,enforceApiRate,type ApiIdentity } from '../developer/keys.js';
import { AccessError,type Scope,uuid } from '../developer/common.js';
import { transaction } from '../db/pool.js';
import { digest } from '../auth/security.js';

type SmtpSocket=Socket|TLSSocket;
const emailValid=(value:unknown):value is string=>typeof value==='string'&&value.length<=254&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
const purposeValid=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9:_-]{1,80}$/.test(value);
const codeDigest=(secret:string,id:string,purpose:string,code:string)=>createHmac('sha256',Buffer.from(secret,'hex')).update(`${id}:${purpose}:${code}`).digest('hex');
async function reply(socket:SmtpSocket):Promise<{code:number;text:string}>{
  return new Promise((resolve,reject)=>{
    let buffer='',lines:string[]=[];
    const cleanup=()=>{socket.off('data',onData);socket.off('error',onError);clearTimeout(timer);};
    const onError=(error:Error)=>{cleanup();reject(error);};
    const onData=(chunk:Buffer|string)=>{
      buffer+=chunk.toString();
      for(;;){
        const end=buffer.indexOf('\r\n');if(end<0)return;
        const line=buffer.slice(0,end);buffer=buffer.slice(end+2);lines.push(line);
        if(/^\d{3} /.test(line)){
          const code=Number(line.slice(0,3));cleanup();
          if(code>=400)reject(new Error('SMTP rejected command'));else resolve({code,text:lines.join('\n')});
          return;
        }
      }
    };
    const timer=setTimeout(()=>{cleanup();reject(new Error('SMTP response timeout'));},15000);
    socket.on('data',onData);socket.once('error',onError);
  });
}
async function command(socket:SmtpSocket,value:string,expected:number){
  socket.write(value+'\r\n');
  const result=await reply(socket);
  if(result.code!==expected)throw new Error('Unexpected SMTP response');
  return result;
}
async function sendSmtp(config:Config,to:string,code:string,purpose:string){
  if(!config.emailSmtpHost||!config.emailSmtpUsername||!config.emailSmtpPassword||!config.emailFrom)throw new AccessError(503,'Email delivery is not configured');
  let socket:SmtpSocket|undefined;
  try{
    const plain=netConnect(config.emailSmtpPort,config.emailSmtpHost);
    socket=plain;
    await new Promise<void>((resolve,reject)=>{plain.once('connect',resolve);plain.once('error',reject);});
    await reply(plain);
    await command(plain,`EHLO ethiosms.local`,250);
    await command(plain,'STARTTLS',220);
    const secure=tlsConnect({socket:plain,servername:config.emailSmtpHost});
    socket=secure;
    await new Promise<void>((resolve,reject)=>{secure.once('secureConnect',resolve);secure.once('error',reject);});
    await command(secure,'EHLO ethiosms.local',250);
    await command(secure,'AUTH LOGIN',334);
    await command(secure,Buffer.from(config.emailSmtpUsername).toString('base64'),334);
    await command(secure,Buffer.from(config.emailSmtpPassword).toString('base64'),235);
    await command(secure,`MAIL FROM:<${config.emailFrom}>`,250);
    await command(secure,`RCPT TO:<${to}>`,250);
    await command(secure,'DATA',354);
    const subject='Your EthioSMS verification code';
    const textBody=`Your verification code is ${code}. It expires in 5 minutes. If you did not request this code, you can ignore this email.\n\nPurpose: ${purpose}`;
    const htmlBody=`<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#172033"><h2>Email verification</h2><p>Use this code to verify your email address:</p><div style="font-size:32px;font-weight:700;letter-spacing:8px;padding:18px;background:#f3f5f8;border-radius:10px;text-align:center">${code}</div><p>This code expires in 5 minutes. If you did not request it, ignore this email.</p></div>`;
    const message=[`From: EthioSMS <${config.emailFrom}>`,`To: <${to}>`,`Subject: ${subject}`,'MIME-Version: 1.0','Content-Type: multipart/alternative; boundary="ethiosms-boundary"','','--ethiosms-boundary','Content-Type: text/plain; charset=UTF-8','',textBody,'','--ethiosms-boundary','Content-Type: text/html; charset=UTF-8','',htmlBody,'','--ethiosms-boundary--',''].join('\r\n').replace(/^\./gm,'..');
    secure.write(message+'\r\n.\r\n');
    await reply(secure);
    await command(secure,'QUIT',221);
  }catch{
    throw new AccessError(502,'Email provider could not deliver the verification code');
  }finally{socket?.destroy();}
}
async function rate(pool:pg.Pool,key:string,max:number){
  const row=(await pool.query(`INSERT INTO ethiosms.auth_limits(key_hash,bucket,hits) VALUES ($1,to_timestamp(floor(extract(epoch FROM now())/900)*900),1)
    ON CONFLICT(key_hash,bucket) DO UPDATE SET hits=ethiosms.auth_limits.hits+1 RETURNING hits`,[digest(key)])).rows[0];
  if(row.hits>max)throw new AccessError(429,'Email verification rate limit reached');
}
export function emailRouter(pool:pg.Pool,config:Config){
  const router=express.Router();
  const guard=(scope:Scope)=>(req:Request,res:Response,next:NextFunction)=>{
    void (async()=>{
      const auth=req.get('Authorization')??'';
      const identity=await authenticateKey(pool,auth.startsWith('Bearer ')?auth.slice(7):undefined,scope);
      await enforceApiRate(pool,identity);
      if(!config.otpSecret)throw new AccessError(503,'Email verification secret is not configured');
      if(!config.emailSmtpHost)throw new AccessError(503,'Email delivery is not configured');
      await rate(pool,`email-ip:${req.ip}`,60);
      res.locals.identity=identity;next();
    })().catch(next);
  };
  router.get('/usage',async(req,res)=>{
    const auth=req.get('Authorization')??'';
    const identity=await authenticateKey(pool,auth.startsWith('Bearer ')?auth.slice(7):undefined,'usage:read');
    await enforceApiRate(pool,identity);
    const result=await pool.query(`SELECT
      count(*) FILTER (WHERE created_at >= (date_trunc('day',now() AT TIME ZONE 'Africa/Addis_Ababa') AT TIME ZONE 'Africa/Addis_Ababa'))::int AS today,
      count(*) FILTER (WHERE created_at >= now()-interval '30 days')::int AS last_30_days,
      count(*) FILTER (WHERE delivery_status='sent' AND created_at >= now()-interval '30 days')::int AS sent_30_days,
      count(*) FILTER (WHERE delivery_status='failed' AND created_at >= now()-interval '30 days')::int AS failed_30_days
      FROM ethiosms.email_verifications WHERE tenant_id=$1 AND application_id=$2`,[identity.tenant_id,identity.application_id]);
    res.json(result.rows[0]);
  });
  router.post('/send',guard('email:send'),express.json({limit:'4kb'}),async(req,res)=>{
    if(!req.is('application/json'))throw new AccessError(415,'Content-Type must be application/json');
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).some(field=>!['to','purpose'].includes(field)))throw new AccessError(400,'Unsupported email verification fields');
    const identity=res.locals.identity as ApiIdentity,to=typeof req.body?.to==='string'?req.body.to.trim().toLowerCase():'',purpose=req.body?.purpose,key=req.get('Idempotency-Key');
    if(!emailValid(to)||!purposeValid(purpose)||!key||!/^[A-Za-z0-9._:-]{1,128}$/.test(key))throw new AccessError(400,'Valid email, purpose and Idempotency-Key required');
    const fingerprint=createHmac('sha256',Buffer.from(config.otpSecret!,'hex')).update(JSON.stringify({to,purpose})).digest('hex');
    const result=await transaction(pool,async client=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[identity.application_id+':'+to+':'+purpose]);
      const replay=(await client.query('SELECT id,expires_at,delivery_status,request_hash FROM ethiosms.email_verifications WHERE tenant_id=$1 AND application_id=$2 AND request_key=$3',[identity.tenant_id,identity.application_id,key])).rows[0];
      if(replay){if(replay.request_hash!==fingerprint)throw new AccessError(409,'Conflicting email verification request');return {id:replay.id,expiresAt:replay.expires_at,status:replay.delivery_status,replay:true};}
      const previous=(await client.query('SELECT created_at FROM ethiosms.email_verifications WHERE tenant_id=$1 AND application_id=$2 AND email=$3 AND purpose=$4 ORDER BY created_at DESC LIMIT 1',[identity.tenant_id,identity.application_id,to,purpose])).rows[0];
      if(previous&&Date.now()-new Date(previous.created_at).getTime()<60000)throw new AccessError(429,'Wait 60 seconds before requesting another code');
      const recent=(await client.query("SELECT count(*) FROM ethiosms.email_verifications WHERE tenant_id=$1 AND application_id=$2 AND email=$3 AND created_at>now()-interval '15 minutes'",[identity.tenant_id,identity.application_id,to])).rows[0];
      if(Number(recent.count)>=5)throw new AccessError(429,'Email verification request limit reached for this address');
      await client.query('UPDATE ethiosms.email_verifications SET superseded_at=now() WHERE tenant_id=$1 AND application_id=$2 AND email=$3 AND purpose=$4 AND consumed_at IS NULL AND superseded_at IS NULL',[identity.tenant_id,identity.application_id,to,purpose]);
      const id=randomUUID(),code=randomInt(0,1000000).toString().padStart(6,'0'),expiresAt=new Date(Date.now()+300000);
      await client.query(`INSERT INTO ethiosms.email_verifications(id,tenant_id,application_id,email,purpose,code_digest,max_attempts,expires_at,request_key,request_hash)
        VALUES($1,$2,$3,$4,$5,$6,5,$7,$8,$9)`,[id,identity.tenant_id,identity.application_id,to,purpose,codeDigest(config.otpSecret!,id,purpose,code),expiresAt,key,fingerprint]);
      return {id,expiresAt,status:'pending',replay:false,code};
    });
    if(!result.replay){
      try{
        await sendSmtp(config,to,result.code!,purpose);
        await pool.query("UPDATE ethiosms.email_verifications SET delivery_status='sent' WHERE id=$1",[result.id]);
      }catch(error){
        await pool.query("UPDATE ethiosms.email_verifications SET delivery_status='failed',superseded_at=now() WHERE id=$1",[result.id]);
        throw error;
      }
    }
    res.status(202).json({verificationId:result.id,expiresAt:result.expiresAt,status:result.replay?result.status:'sent'});
  });
  router.post('/verify',guard('email:verify'),express.json({limit:'4kb'}),async(req,res)=>{
    if(!req.is('application/json'))throw new AccessError(415,'Content-Type must be application/json');
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).some(field=>!['verificationId','purpose','code'].includes(field)))throw new AccessError(400,'Unsupported verification fields');
    const identity=res.locals.identity as ApiIdentity,id=req.body?.verificationId,purpose=req.body?.purpose,code=req.body?.code;
    if(!uuid(id)||!purposeValid(purpose)||typeof code!=='string'||!/^\d{6}$/.test(code))throw new AccessError(400,'Valid verification ID, purpose and six-digit code required');
    const verified=await transaction(pool,async client=>{
      const row=(await client.query('SELECT * FROM ethiosms.email_verifications WHERE tenant_id=$1 AND application_id=$2 AND id=$3 AND purpose=$4 FOR UPDATE',[identity.tenant_id,identity.application_id,id,purpose])).rows[0];
      if(!row||row.delivery_status!=='sent'||row.consumed_at||row.superseded_at||new Date(row.expires_at).getTime()<=Date.now()||row.attempts>=row.max_attempts)return false;
      const actual=Buffer.from(row.code_digest,'hex'),expected=Buffer.from(codeDigest(config.otpSecret!,id,purpose,code),'hex');
      const correct=actual.length===expected.length&&timingSafeEqual(actual,expected);
      await client.query('UPDATE ethiosms.email_verifications SET attempts=attempts+1,consumed_at=CASE WHEN $2 THEN now() ELSE consumed_at END WHERE id=$1',[id,correct]);
      return correct;
    });
    res.json({verified});
  });
  router.use((error:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    if(error instanceof AccessError){res.status(error.status).json({error:error.message});return;}
    const status=(error as {status?:number})?.status;
    res.status(status===400||status===413?status:503).json({error:status===400?'Invalid JSON':status===413?'Request too large':'Email verification service unavailable'});
  });
  return router;
}
