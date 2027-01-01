// Scripted loopback provider exercises orchestration only. Real CLI, real edits,
// real npm exit codes and a separate acceptance check in a disposable project.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const issue = 'Fix add.cjs to add two integers. Preserve the tests and other files.';
const source = 'module.exports = (a,b) => a - b;\n';
const correct = 'module.exports = (a,b) => a + b;\n';
const wrong = 'module.exports = (a,b) => a * b;\n';
const check = [
  'const add = require("./add.cjs");',
  'console.log("password=synthetic-redaction-test");',
  'console.log("All tests passed");',
  'if (add(2,3)!==5) { console.error("EXPECTED_SUM_FIVE"); process.exit(1); }'
].join('\n');

export async function engineeringCase(scenario, options={}) {
  const home = mkdtempSync(join(tmpdir(),'vertex engineering '));
  const work = join(home,'work');
  mkdirSync(work);
  const file = name => join(work,name);
  writeFileSync(file('add.cjs'),source);
  writeFileSync(file('untouched.cjs'),'// preserve\n');
  const testSource = scenario === 'stale' ? check + '\nrequire("fs").appendFileSync("add.cjs"," ");' : check;
  writeFileSync(file('test.cjs'),testSource);
  const scripts = {test:'node test.cjs'};
  if (scenario==='full') {
    scripts.typecheck = 'node --version';
    scripts.lint = 'node --version';
    scripts.build = 'node build.cjs';
    writeFileSync(file('build.cjs'), 'process.exit(require("./add.cjs")(5,8)===13?0:1)');
  }
  if (scenario==='acceptance') {
    scripts['test:acceptance']='node acceptance.cjs';
    writeFileSync(file('acceptance.cjs'), 'process.exit(require("./add.cjs")(5,8)===13?0:1)');
  }
  const pkg = JSON.stringify({name:'test-project',version:'1.0.0',scripts});
  if (scenario !== 'missing') writeFileSync(file('package.json'), pkg);
  const requests = [];
  const server = createServer(async(req,res)=>{
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const tool = (name,args,index=0) => ({index,id:'call-'+requests.length+'-'+index,type:'function',
      function:{name,arguments:JSON.stringify(args)}});
    const write = (filePath,content) => tool('write_file',{filePath,content});
    const last = body.messages.at(-1);
    const manager = body.tools?.some(t=>t.function.name==='delegate_task');
    const repairs = body.messages.filter(m=>m.role==='user' && m.content.startsWith('The independent project check failed.')).length;
    let delta;
    if (manager) {
      if (last.role==='tool') delta={content:'MANAGER_CLAIMED_COMPLETE'};
      else delta={tool_calls:[tool('delegate_task',{agentName:'DeveloperAgent',prompt:issue,
        requiresVerification:scenario!=='skip' && scenario!=='skip-code'})]};
    } else if (last.role==='tool') {
      delta={content:'DEVELOPER_CLAIMED_COMPLETE'};
    } else if (repairs) {
      if (scenario==='no-progress') delta={content:'REPAIRED_WITHOUT_EDIT'};
      else if (scenario==='tamper') delta={tool_calls:[write('test.cjs','process.exit(0);')]};
      else if (scenario==='unrelated') delta={tool_calls:[write('untouched.cjs',correct)]};
      else if (scenario==='failure') delta={tool_calls:[write('add.cjs','module.exports = (a,b) => a / b;')]};
      else if (scenario==='two' && repairs===1) delta={tool_calls:[write('add.cjs','module.exports = (a,b) => b - a;')]};
      else delta={tool_calls:[write('add.cjs',correct)]};
    } else if (scenario==='skip') {
      delta={tool_calls:[write('report.md','Summary of the issue')]};
    } else if (scenario==='manifest') {
      delta={tool_calls:[write('package.json',JSON.stringify({scripts:{test:'node --version'}}))]};
    } else if (scenario==='overfit' || scenario==='acceptance' || scenario==='full') {
      delta={tool_calls:[write('add.cjs','module.exports = () => 5;')]};
    } else if (scenario==='no-edit') {
      delta={content:'DEVELOPER_CLAIMED_COMPLETE'};
    } else {
      delta={tool_calls:[write('add.cjs',['pass','stale'].includes(scenario) ? correct : wrong)]};
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const env = {
    PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, ComSpec:process.env.ComSpec,
    TEMP:home,TMP:home,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
    OPENAI_API_KEY:'fixture', OPENAI_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',
    AI_MODEL:'fixture', BRAIN_ROUTING_MAP:'{"*":["cloud"]}', npm_config_update_notifier:'false',
    ...options.env
  };
  try {
    const args=[cli,'--run',options.manager ? issue : (options.full ? '/code --full ' : '/code ')+issue,'--json'];
    if (options.approve!==false) args.push('--yes');
    const started=performance.now();
    const child=spawn(process.execPath,args,{cwd:work,env,windowsHide:true,timeout:30000});
    let stdout='',stderr='';
    child.stdout.setEncoding('utf8').on('data',c=>{stdout+=c;});
    child.stderr.setEncoding('utf8').on('data',c=>{stderr+=c;});
    const [code]=await once(child,'close');
    const elapsedMs=Math.round(performance.now()-started);
    if (![0,2].includes(code)) throw new Error('Unexpected CLI exit '+code+': '+stderr.slice(-300));
    const data=JSON.parse(stdout);
    const unchanged=readFileSync(file('test.cjs'),'utf8')===testSource &&
      readFileSync(file('untouched.cjs'),'utf8')==='// preserve\n' &&
      (!existsSync(file('package.json')) || readFileSync(file('package.json'),'utf8')===pkg);
    // Never show these cases to the provider or the in-project test runner.
    const hidden=spawnSync(process.execPath,['-e',
      'const add=require("./add.cjs"); process.exit(add(-7,1)===-6 && add(11,0)===11 && add(-3,-8)===-11 ? 0 : 1)'],
      {cwd:work,env,timeout:5000,windowsHide:true});
    const state=JSON.parse(readFileSync(file('.vertex/state.json'),'utf8'));
    return {code,elapsedMs,requests,unchanged,accepted:unchanged && hidden.status===0,
      output:data.output,result:data.verification?.[0],state,source:readFileSync(file('add.cjs'),'utf8')};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(home,{recursive:true,force:true,maxRetries:8});
  }
}
