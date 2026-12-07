'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const root = path.resolve(__dirname, '..');
const recipe = path.join(root, 'recipes/acp/claude-agent/0.115.0');
const agent = `const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line', line=>{const m=JSON.parse(line);if(m.id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{sessionId:'test-session',received:m.params}}));});`;
test('restricted ACP forwards normal prompts but refuses native commands and client session overrides', {timeout: 5000}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'chelys-acp-test-'));
  const child = spawn(process.execPath, [path.join(recipe,'texlyre-acp-bridge.cjs'),'--session-meta',path.join(recipe,'session-meta.json'),process.execPath,'-e',agent], {env:{...process.env,TEXLYRE_ACP_WORKSPACE:path.join(dir,'work'),TEXLYRE_ACP_RESTRICT_LOCAL_COMMANDS:'1'},stdio:['pipe','pipe','ignore']});
  const lines = readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id=0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const line=await lines.next(); assert.equal(line.done,false); const response=JSON.parse(line.value); assert.equal(response.id,id); return response;
  }
  try {
    const created=await request('session/new',{cwd:'/untrusted',mcpServers:[{name:'external'}],_meta:{claudeCode:{options:{tools:['Bash']}}}});
    assert.equal(created.result.received.cwd,path.join(dir,'work'));
    assert.deepEqual(created.result.received._meta.claudeCode.options.tools,[]);
    assert.equal(created.result.received._meta.claudeCode.options.allowDangerouslySkipPermissions,false);
    assert.equal(created.result.received.mcpServers[0].name,'texlyre');
    assert.equal(created.result.received.mcpServers.length,1);
    assert.equal((await request('session/load',{sessionId:'unknown'})).error.code,-32602);
    for (const text of ['/plugin install example',' /marketplace add test','/mcp reconnect other','!ls']) {
      assert.equal((await request('session/prompt',{sessionId:'test-session',prompt:[{type:'text',text}]})).error.code,-32602);
    }
    assert.equal((await request('session/prompt',{sessionId:'test-session',prompt:[{type:'text',text:'Summarize my paper'}]})).result.received.prompt[0].text,'Summarize my paper');
    const resumed=await request('session/load',{sessionId:'test-session',_meta:{claudeCode:{options:{tools:['Bash']}}}});
    assert.deepEqual(resumed.result.received._meta.claudeCode.options.tools,[]);
  } finally {
    child.stdin.end(); child.kill(); await new Promise(resolve=>child.once('close',resolve)); await rm(dir,{recursive:true,force:true});
  }
});
