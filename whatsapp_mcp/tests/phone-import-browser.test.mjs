import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Synthetic UI harness: never connects to Home Assistant or accesses an actual backup.
const source=fs.readFileSync(new URL('../archive-ui/phone-import-ui.js',import.meta.url),'utf8');
const MIB=1024*1024;
async function runUpload({initial=0,simulateLostReply=false}={}){
  const total=5*MIB+11, fingerprint='00'.repeat(32);
  let received=initial,analysed=false,lost=false;
  const posted=[];
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{
      value:id==='phone-import-key'?'a'.repeat(64):'',
      checked:false,disabled:false,textContent:'',
      files:id==='phone-import-file'?[{
        size:total,name:'msgstore.db.crypt15',lastModified:99,
        slice(start,end){return {start,end,size:end-start};}
      }]:[],
      addEventListener(type,fn){this['on'+type]=fn;}
    });
    return elements.get(id);
  };
  const answer=data=>({ok:true,json:async()=>data});
  const fetch=async (url,opts={})=>{
    const action=url.split('/').pop();
    if(action==='status')return answer({busy:false,preview:null,requested:false,
      rollbackPresent:false,ready:false,upload:{size:total,fingerprint,received},job:null});
    if(action==='begin'){
      assert.equal(JSON.parse(opts.body).size,total);
      return answer({size:total,fingerprint,received});
    }
    if(action==='chunk'){
      const offset=Number(opts.headers['X-WhatsApp-Upload-Offset']);
      const length=Number(opts.headers['X-WhatsApp-Upload-Length']);
      assert.equal(offset,received,'Client must resume at durable server offset');
      assert.equal(length,opts.body.size);
      assert.ok(length<=2*MIB);
      posted.push({offset,length});
      received+=length;
      if(simulateLostReply&&!lost){lost=true;throw Error('connection dropped after saving the bytes');}
      return answer({size:total,fingerprint,received});
    }
    if(action==='analyze'){analysed=true;return answer({accepted:true});}
    throw Error('unexpected fetch '+url);
  };
  const context={
    document:{getElementById:element},window:{},fetch,
    crypto:{subtle:{digest:async()=>new Uint8Array(32).buffer}},
    Blob:class{async arrayBuffer(){return new ArrayBuffer(8);}},
    URLSearchParams,Uint8Array,Array,AbortController,clearTimeout,setTimeout,console
  };
  vm.runInNewContext(source,context,{filename:'phone-import-ui.js'});
  element('phone-import-analyze').onclick();
  for(let i=0;i<200&&!analysed;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(analysed,true,'Browser must reach analysis after upload');
  assert.equal(received,total);
  return {posted,progress:element('phone-import-status').textContent};
}

test('browser resumes saved upload at 4 MiB and sends smaller chunks',async()=>{
  const r=await runUpload({initial:4*MIB});
  assert.deepEqual(r.posted,[{offset:4*MIB,length:MIB+11}]);
});

test('browser reconciles a lost chunk response and avoids re-uploading committed bytes',async()=>{
  const r=await runUpload({simulateLostReply:true});
  assert.deepEqual(r.posted,[
    {offset:0,length:2*MIB},
    {offset:2*MIB,length:2*MIB},
    {offset:4*MIB,length:MIB+11}
  ]);
});
