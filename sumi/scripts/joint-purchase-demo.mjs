import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SERVER_IDS, createServerKeys, serverDescriptor, createCompanyKeys, createRegistry, defineRound, createSubmission, createJointAggregator, combineJointTotals } from '../src/joint-purchase.js';

// 共同購入・共同配送の秘密計算を、3つの集計担当を別々の子プロセスで動かして自動実行する。
// データはすべて架空。親プロセスは主催者・各社・通信経路の役をまとめて演じるため、各社の入力値を知っている。
// 担当の秘密鍵と、復号した持ち分は子プロセスの中だけにある。ネットワークポートは使わず、親子間の IPC で通信する。
const scriptPath=fileURLToPath(import.meta.url);

// ---------- 子プロセス：集計担当 ----------
async function runAggregatorProcess(server){
  if(!process.send||!SERVER_IDS.includes(server))throw new Error('集計担当の起動方法が不正です。');
  const keys=createServerKeys(server),rounds=new Map();
  process.on('message',async message=>{
    const reply=body=>process.send({id:message?.id,...body});
    try{
      if(message?.type==='shutdown'){process.disconnect();return;}
      if(message?.type==='open'){
        rounds.set(message.round.roundId,await createJointAggregator({server,round:message.round,registry:message.registry,signSecretKey:keys.signSecretKey,encryptSecretKey:keys.encryptSecretKey}));
        return reply({ok:true});
      }
      const aggregator=rounds.get(message?.roundId);
      if(!aggregator)throw new Error('受付中の回ではありません。');
      if(message.type==='submit'){const r=await aggregator.receive(message.package);return reply({ok:true,company:r.company});}
      if(message.type==='publish')return reply({ok:true,total:await aggregator.publish()});
      throw new Error('不明な指示です。');
    }catch(error){reply({ok:false,error:error.message});}
  });
  process.send({type:'ready',server,pid:process.pid,descriptor:serverDescriptor(keys)});
}

// ---------- 親プロセス ----------
function startAggregator(server){
  const child=fork(scriptPath,['--aggregator',server],{stdio:['ignore','inherit','inherit','ipc']});
  const pending=new Map();let next=0;
  const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(`集計担当 ${server} の起動がタイムアウトしました。`)),20000);
    child.once('error',reject);
    child.once('exit',code=>{clearTimeout(timer);reject(new Error(`集計担当 ${server} が終了しました（${code}）。`));for(const p of pending.values())p.reject(new Error(`集計担当 ${server} が終了しました。`));});
    child.on('message',message=>{
      if(message?.type==='ready'){
        clearTimeout(timer);
        if(message.server!==server||message.pid!==child.pid||message.descriptor?.id!==server)return reject(new Error('集計担当の起動情報が不正です。'));
        return resolve(message);
      }
      const p=pending.get(message?.id);if(p){pending.delete(message.id);p.resolve(message);}
    });
  });
  const call=body=>new Promise((resolve,reject)=>{
    const id=++next;pending.set(id,{resolve,reject});
    child.send({id,...body},error=>{if(error){pending.delete(id);reject(error);}});
  });
  const stop=()=>new Promise(resolve=>{
    if(child.exitCode!==null||child.signalCode!==null)return resolve();
    const timer=setTimeout(()=>child.kill(),3000);
    child.once('exit',()=>{clearTimeout(timer);resolve();});
    if(child.connected)child.send({type:'shutdown'},error=>{if(error)child.kill();});else child.kill();
  });
  return {server,child,ready,call,stop};
}

async function main(){
  const workers=SERVER_IDS.map(startAggregator);
  try{
    const infos=await Promise.all(workers.map(w=>w.ready));
    assert.equal(new Set(infos.map(i=>i.pid)).size,3);
    console.log('■ 集計担当を別々の子プロセスで起動しました');
    for(const i of infos)console.log(`  ${i.server}: プロセスID ${i.pid}、署名公開鍵 ${i.descriptor.signPublicKey.slice(0,16)}…（秘密鍵はプロセス内のみ）`);

    // 架空の企業と参加資格。親プロセスが各社の鍵をまとめて作るのはデモのため。
    const companies=[
      {id:'kitayama-seika',name:'北山製菓（架空）'},
      {id:'minato-buhin',name:'港部品工業（架空）'},
      {id:'sakura-insatsu',name:'さくら印刷（架空）'},
      {id:'tokai-textile',name:'東海テキスタイル（架空）'}
    ].map(c=>({...c,...createCompanyKeys()}));
    const outsider={id:'yami-shoji',name:'闇商事（架空・未登録）',...createCompanyKeys()};
    const byId=Object.fromEntries(companies.map(c=>[c.id,c]));
    const registry=createRegistry(companies.map(({id,name,publicKey})=>({id,name,publicKey})));
    const servers=infos.map(i=>i.descriptor);
    console.log(`■ 参加資格：登録済み ${companies.length}社（${companies.map(c=>c.name).join('、')}）`);

    const purchase=await defineRound({roundId:'purchase-2026-12',kind:'purchase',title:'12月の共同購入（架空）',max:500,servers,registry,fields:[
      {key:'copy-paper',label:'再生コピー用紙（箱）',threshold:1000},
      {key:'cardboard',label:'配送用段ボール（束）',threshold:800}
    ]});
    const delivery=await defineRound({roundId:'delivery-2026-12',kind:'delivery',title:'12月の共同配送（架空）',max:40,servers,registry,fields:[
      {key:'nagoya-toyota',label:'名古屋→豊田',threshold:24},
      {key:'nagoya-okazaki',label:'名古屋→岡崎',threshold:24},
      {key:'ichinomiya-gifu',label:'一宮→岐阜',threshold:24},
      {key:'toyohashi-hamamatsu',label:'豊橋→浜松',threshold:24}
    ]});
    const trial=await defineRound({roundId:'delivery-2026-12-trial',kind:'delivery',title:'2社だけの試行（架空）',max:40,servers,registry,fields:[{key:'nagoya-toyota',label:'名古屋→豊田',threshold:10}]});
    for(const round of [purchase,delivery,trial])for(const w of workers){const r=await w.call({type:'open',round,registry});if(!r.ok)throw new Error(r.error);}

    const submit=async(round,pkg)=>Promise.all(workers.map(w=>w.call({type:'submit',roundId:round.roundId,package:pkg})));
    const expectAccepted=async(round,pkg,label)=>{
      const rs=await submit(round,pkg);
      if(!rs.every(r=>r.ok))throw new Error(`${label}が受理されませんでした: ${rs.map(r=>r.error).join(' / ')}`);
      console.log(`  受理：${label}（3担当とも署名・範囲証明・持ち分を検証）`);
    };
    const expectRejected=async(round,pkg,label)=>{
      const rs=await submit(round,pkg);
      if(rs.some(r=>r.ok))throw new Error(`${label}が受理されてしまいました。`);
      console.log(`  拒否：${label} → ${rs[0].error}`);
      return rs[0].error;
    };
    const publish=async round=>{
      const rs=await Promise.all(workers.map(w=>w.call({type:'publish',roundId:round.roundId})));
      const failed=rs.find(r=>!r.ok);if(failed)throw new Error(failed.error);
      return rs.map(r=>r.total);
    };

    // ---- 1. 共同購入 ----
    console.log(`\n■ 1. ${purchase.title}：品目ごとの総数量が割引条件を満たすか（各社の上限 ${purchase.max}）`);
    const purchaseValues={'kitayama-seika':[320,200],'minato-buhin':[150,90],'sakura-insatsu':[410,150],'tokai-textile':[260,120]};
    const deliveryValues={'kitayama-seika':[8,0,12,3],'minato-buhin':[10,5,0,2],'sakura-insatsu':[4,6,9,0],'tokai-textile':[6,3,7,1]};
    // 通信経路上の改ざん：さくら印刷の提出物の、S2 宛ての暗号文を1文字変える。
    const sakura=await createSubmission(purchase,'sakura-insatsu',byId['sakura-insatsu'].secretKey,purchaseValues['sakura-insatsu']);
    const tampered=structuredClone(sakura);const ct=tampered.payload.boxes.S2.ciphertext;
    tampered.payload.boxes.S2.ciphertext=(ct[0]==='0'?'1':'0')+ct.slice(1);
    await expectRejected(purchase,tampered,'経路上で持ち分（S2宛て暗号文）を改ざんした提出');
    for(const c of companies){
      const pkg=c.id==='sakura-insatsu'?sakura:await createSubmission(purchase,c.id,c.secretKey,purchaseValues[c.id]);
      await expectAccepted(purchase,pkg,`${c.name}の希望数量（値は非公開）`);
    }
    await expectRejected(purchase,await createSubmission(purchase,'kitayama-seika',byId['kitayama-seika'].secretKey,[500,500]),'北山製菓の同じ回への二重提出');
    const minatoDelivery=await createSubmission(delivery,'minato-buhin',byId['minato-buhin'].secretKey,deliveryValues['minato-buhin']);
    await expectRejected(purchase,minatoDelivery,'港部品工業の「共同配送」の回の持ち分を共同購入へ流用');
    await expectRejected(purchase,await createSubmission(purchase,outsider.id,outsider.secretKey,[100,100]),`${outsider.name}の参加`);
    await expectRejected(purchase,await createSubmission(purchase,'tokai-textile',outsider.secretKey,[100,100]),'未登録の鍵で東海テキスタイルになりすました提出');
    try{await createSubmission(purchase,'tokai-textile',byId['tokai-textile'].secretKey,[900,0]);throw new Error('手元の確認が働きませんでした。');}
    catch(error){assert.match(error.message,/0以上500以下/);console.log(`  手元の確認：上限超えの 900 は作成時点で止まります → ${error.message}`);}
    // 改ざんした企業プログラムを模擬：手元の確認を外しても、範囲証明が作れないため担当が拒否する。
    // 東海テキスタイルは受理済みなので、二重提出として止まらないよう同じ不正を別の回で試す。
    console.log('  （以下は手元の確認を外した不正な企業プログラムを模擬。2社だけの試行回へ送ります）');
    await expectRejected(trial,await createSubmission(trial,'tokai-textile',byId['tokai-textile'].secretKey,[45],{skipLocalRangeCheck:true}),'上限40を超える 45 の空き容量');
    await expectRejected(trial,await createSubmission(trial,'tokai-textile',byId['tokai-textile'].secretKey,[-5],{skipLocalRangeCheck:true}),'負の値 -5 の空き容量');

    const purchaseTotals=await publish(purchase);
    console.log('  各担当が公開したのは自分の持ち分の合計だけです（乱数に見える値）:');
    for(const t of purchaseTotals)console.log(`    ${t.payload.server}: ${t.payload.sums.map(s=>`${s.key}=${s.value.slice(0,12)}…`).join('、')}`);
    const forged=structuredClone(purchaseTotals);forged[1].payload.sums[0].value='0'.repeat(63)+'1';
    await assert.rejects(combineJointTotals(purchase,registry,forged),/署名/);
    console.log('  拒否：S2 の公開した合計を書き換えたもの → 集計担当 S2 の署名を検証できません。');
    console.log('  （担当自身が署名し直した偽の合計も、公開コミットメントとの照合で拒否します。これは自動テストで確認しています）');
    const bought=await combineJointTotals(purchase,registry,purchaseTotals);
    for(const f of bought.fields)console.log(`  結果：${f.label} 総数 ${f.total}（条件 ${f.threshold} 以上）→ ${f.meets?'割引条件を満たします':'割引条件に届きません'}`);
    assert.deepEqual(bought.fields.map(f=>f.total),[1140,560]);

    // ---- 2. 共同配送 ----
    console.log(`\n■ 2. ${delivery.title}：ルート別の空き容量（パレット、各社の上限 ${delivery.max}）の合計で共同配送するルートを選ぶ`);
    for(const c of companies){
      const pkg=c.id==='minato-buhin'?minatoDelivery:await createSubmission(delivery,c.id,c.secretKey,deliveryValues[c.id]);
      await expectAccepted(delivery,pkg,`${c.name}のルート別空き容量（値は非公開）`);
    }
    await expectRejected(delivery,minatoDelivery,'港部品工業の同じ提出物の再送');
    const routes=await combineJointTotals(delivery,registry,await publish(delivery));
    for(const f of routes.fields)console.log(`  ${f.label}: 合計空き ${f.total}（必要 ${f.threshold}）→ ${f.meets?'共同配送できます':'見送り'}`);
    console.log(`  選ばれたルート：${routes.fields.filter(f=>f.meets).map(f=>f.label).join('、')}`);
    assert.deepEqual(routes.selected,['nagoya-toyota','ichinomiya-gifu']);

    // ---- 3. 少人数による逆算の防止 ----
    console.log(`\n■ 3. ${trial.title}：最小参加社数 ${trial.minParticipants} 社`);
    for(const id of ['kitayama-seika','sakura-insatsu'])await expectAccepted(trial,await createSubmission(trial,id,byId[id].secretKey,[deliveryValues[id][0]]),`${byId[id].name}の空き容量`);
    const small=await Promise.all(workers.map(w=>w.call({type:'publish',roundId:trial.roundId})));
    assert.ok(small.every(r=>!r.ok));
    console.log(`  拒否：合計の公開 → ${small[0].error}`);
    console.log('  （2社の合計を公開すると、片方の会社は自分の値を引くだけで相手の値が分かるためです）');

    console.log('\n■ まとめ');
    console.log('  各社の個別数量・空き容量は、どの集計担当にも、結果の受取側にも渡していません（公開は総数と判定のみ）。');
    console.log('  前提：3つの集計担当が結託しないこと。親プロセスは各社役も兼ねるため入力値を知っています（デモの都合）。');
    console.log('  参加3社のとき、2社が結託すると残り1社の値は総数から分かります。最小参加社数は逆算を減らす対策で、完全には防げません。');
    console.log('共同購入・共同配送の秘密計算デモが最後まで正常に終了しました。');
  }finally{
    await Promise.all(workers.map(w=>w.stop()));
  }
}

if(process.argv[2]==='--aggregator')await runAggregatorProcess(process.argv[3]);
else if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
