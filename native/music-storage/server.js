'use strict';
// Original narrow-purpose internal audio store. Node 8 compatible, no npm dependencies.
const fs=require('fs'), path=require('path'), net=require('net'), crypto=require('crypto'), cp=require('child_process');
const MiB=1048576, GiB=1024*MiB;
const ROOT='/var/opt/nextgen-local-music', SOCKET='/run/nextgen-music-storage/store.sock';
const LIMIT=20*GiB, RESERVE=10*GiB, MAX_TRACKS=3000, MAX_HEADER=8192;
const NAME=/^([0-9a-f]{64})\.(mp3|m4a|flac|wav)$/;
const TOKEN=/^[0-9a-f]{64}$/;
const sizeLimit=name=>name.endsWith('.wav')?GiB:512*MiB;
function err(code,msg){const e=new Error(msg||code);e.code=code;return e;}
function disk(dir){return new Promise((resolve,reject)=>cp.execFile('df',['-Pk',dir],{timeout:5000,maxBuffer:16384,env:{PATH:'/bin:/usr/bin',LC_ALL:'C'}},(e,out)=>{
    const line=String(out||'').trim().split('\n').pop(), m=/\s(\d+)\s+\d+%\s+[^\n]+$/.exec(line||'');
    if(e||!m)return reject(err('EIO','Cannot measure free space'));resolve(Number(m[1])*1024);
}));}
function syncDir(dir){const d=fs.openSync(dir,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
function dirOf(root,n){const dir=path.join(root,n);try{fs.mkdirSync(dir,{mode:n==='tracks'?0o755:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
    const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o022))throw err('EACCES','Unsafe store directory');fs.chmodSync(dir,n==='tracks'?0o755:0o700);return dir;}
function validateMeta(m){
    if(!m||typeof m!=='object')throw err('EINVAL','Metadata required');
    const out={};
    for(const k of ['title','artist','album']){if(typeof m[k]!=='string'||m[k].length>128||/[\x00-\x1f\x7f]/.test(m[k]))throw err('EINVAL','Bad metadata');out[k]=m[k];}
    if(!Number.isInteger(m.number)||m.number<0||m.number>999)throw err('EINVAL','Bad track number');out.number=m.number;return out;
}
function serve(opts){
    const o=opts||{},root=o.root||ROOT,sock=o.socket||SOCKET,limit=o.limit||LIMIT,reserve=o.reserve===undefined?RESERVE:o.reserve,free=o.free||disk;
    const rootStat=fs.lstatSync(root);
    if(!rootStat.isDirectory()||rootStat.uid!==process.getuid()||rootStat.isSymbolicLink()||(rootStat.mode&0o022))throw err('EACCES','Unsafe root');
    const tracks=dirOf(root,'tracks'),secretDir=dirOf(root,'private'),tokenFile=path.join(secretDir,'token');
    for(const n of fs.readdirSync(tracks))if(/^\.part-[0-9a-f]{32}(\.json)?$/.test(n))fs.unlinkSync(path.join(tracks,n));
    let token=null;try{token=fs.readFileSync(tokenFile,'ascii').trim();if(!TOKEN.test(token))throw err('EACCES','Bad saved token');}catch(e){if(e.code!=='ENOENT')throw e;}
    let active=false;
    function auth(t,op){
        if(typeof t!=='string'||!TOKEN.test(t))throw err('EACCES','Invalid owner token');
        if(!token){if(op!=='info')throw err('EACCES','Owner not initialized');const fd=fs.openSync(tokenFile,'wx',0o600);try{fs.writeFileSync(fd,t);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}syncDir(secretDir);token=t;}
        if(!crypto.timingSafeEqual(Buffer.from(token,'hex'),Buffer.from(t,'hex')))throw err('EACCES','Wrong owner token');
    }
    function inventory(){let bytes=0,count=0;for(const n of fs.readdirSync(tracks)){if(!NAME.test(n))continue;const s=fs.lstatSync(path.join(tracks,n));if(!s.isFile()||s.isSymbolicLink())throw err('EIO','Unsafe stored entry');bytes+=s.size;count++;}return {bytes,count};}
    const server=(o.createServer||net.createServer)(c=>{
        let buf=Buffer.alloc(0),header=true,u=null,locked=false,dead=false;
        const send=(obj)=>{if(!c.destroyed)c.end(JSON.stringify(obj)+'\n');};
        const drop=()=>{if(u){if(u.fd!==undefined){try{fs.closeSync(u.fd);}catch(e){}u.fd=undefined;}for(const f of [u.tmp,u.metaTmp])if(f)try{fs.unlinkSync(f);}catch(e){}u=null;}if(locked){locked=false;active=false;}};
        const fail=e=>{drop();send({error:String(e.message||e),code:e.code||'EIO'});};
        c.setTimeout(30000,()=>c.destroy());c.on('error',()=>{});c.on('close',()=>{dead=true;drop();});
        async function commit(){
            c.pause();
            try{
                if(u.got!==u.size||u.hash.digest('hex')!==u.id)throw err('EIO','Content hash mismatch');
                const remaining=await free(root);if(!Number.isFinite(remaining)||remaining<reserve)throw err('RESERVE','Free space reserve');
                if(dead||!u)return;
                fs.fchmodSync(u.fd,0o644);fs.fsyncSync(u.fd);fs.closeSync(u.fd);u.fd=undefined;
                const fd=fs.openSync(u.metaTmp,'wx',0o644);try{fs.writeFileSync(fd,JSON.stringify(u.meta));fs.fchmodSync(fd,0o644);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
                // link refuses overwrite; never replace verified content or delete originals.
                fs.linkSync(u.tmp,u.target);fs.unlinkSync(u.tmp);u.tmp=null;
                fs.renameSync(u.metaTmp,u.target+'.json');u.metaTmp=null;syncDir(tracks);
                drop();send({ok:true});
            }catch(e){if(!dead)fail(e);}
        }
        function receive(b){
            try{if(!u||u.fd===undefined)throw err('EINVAL','Unexpected bytes');
                if(b.length>u.size-u.got)throw err('EINVAL','Too many bytes');
                let at=0;while(at<b.length){const w=fs.writeSync(u.fd,b,at,b.length-at);if(w<=0)throw err('EIO','Short write');at+=w;}
                u.hash.update(b);u.got+=b.length;if(u.got===u.size)commit();
            }catch(e){fail(e);}
        }
        async function start(msg,rest){
            try{
                if(!msg||typeof msg!=='object'||!['info','put','delete'].includes(msg.op))throw err('EINVAL','Bad operation');
                auth(msg.token,msg.op);
                if(msg.op==='info'){if(rest.length)throw err('EINVAL');return send(Object.assign({ok:true,limit,reserve,free:await free(root)},inventory()));}
                if(active)throw err('EBUSY','Storage busy');active=true;locked=true;
                if(typeof msg.name!=='string'||!NAME.test(msg.name))throw err('EINVAL','Bad content name');
                const target=path.join(tracks,msg.name);
                if(msg.op==='delete'){
                    if(rest.length)throw err('EINVAL');
                    try{fs.unlinkSync(target);}catch(e){if(e.code!=='ENOENT')throw e;}
                    try{fs.unlinkSync(target+'.json');}catch(e){if(e.code!=='ENOENT')throw e;}syncDir(tracks);drop();return send({ok:true});
                }
                const size=msg.size,id=NAME.exec(msg.name)[1];
                if(!Number.isSafeInteger(size)||size<8||size>sizeLimit(msg.name))throw err('EFBIG','Invalid file size');
                const meta=Object.assign({id,ext:path.extname(msg.name),bytes:size,storage:'external'},validateMeta(msg.meta));
                const used=inventory();
                if(fs.existsSync(target)){
                    const s=fs.lstatSync(target);
                    if(!s.isFile()||s.isSymbolicLink()||s.size!==size)throw err('EEXIST','Conflicting stored media');
                    // A prior interrupted commit may have left audio without its metadata. Verify file before repairing.
                    const h=crypto.createHash('sha256'); await new Promise((resolve,reject)=>{const r=fs.createReadStream(target);r.on('data',b=>h.update(b));r.on('end',resolve);r.on('error',reject);});
                    if(dead)return;if(h.digest('hex')!==id)throw err('EIO','Existing media hash mismatch');
                    const t=path.join(tracks,'.part-'+crypto.randomBytes(16).toString('hex')+'.json');
                    try{const fd=fs.openSync(t,'wx',0o644);try{fs.writeFileSync(fd,JSON.stringify(meta));fs.fchmodSync(fd,0o644);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
                        fs.renameSync(t,target+'.json');syncDir(tracks);}finally{try{fs.unlinkSync(t);}catch(e){}}
                    drop();return send({ok:true,existing:true});
                }
                if(used.count>=MAX_TRACKS||used.bytes+size>limit)throw err('CAPACITY','Collection limit');
                const avail=await free(root);if(dead)return;if(!Number.isFinite(avail)||avail<size+reserve)throw err('RESERVE','Free space reserve');
                const tmp=path.join(tracks,'.part-'+crypto.randomBytes(16).toString('hex'));
                u={tmp,metaTmp:tmp+'.json',target,meta,id,size,got:0,hash:crypto.createHash('sha256'),fd:fs.openSync(tmp,'wx',0o644)};
                // Send readiness before client streams. No unbounded buffering.
                if(rest.length)throw err('EINVAL','Wait for ready');
                c.write('{"ready":true}\n');c.resume();
            }catch(e){if(!dead)fail(e);else drop();}
        }
        c.on('data',b=>{
            if(!header){receive(b);return;}
            const lf=b.indexOf(10);
            if(lf<0){if(buf.length+b.length>MAX_HEADER)return fail(err('EINVAL','Header too long'));buf=Buffer.concat([buf,b]);return;}
            if(buf.length+lf>MAX_HEADER)return fail(err('EINVAL','Header too long'));
            header=false;c.pause();try{const msg=JSON.parse(Buffer.concat([buf,b.slice(0,lf)]).toString('utf8'));buf=null;start(msg,b.slice(lf+1));}catch(e){fail(err('EINVAL','Invalid request'));}
        });
    });
    if(fs.existsSync(sock)){const s=fs.lstatSync(sock);if(!s.isSocket()||s.uid!==process.getuid())throw err('EACCES','Unsafe socket');fs.unlinkSync(sock);}
    server.listen(sock,()=>{if(!o.createServer)fs.chmodSync(sock,0o660);});return server;
}
if(require.main===module){const server=serve();server.on('error',e=>{console.error(e.message);process.exitCode=1;});}
module.exports={serve,LIMIT,RESERVE,ROOT,SOCKET};
