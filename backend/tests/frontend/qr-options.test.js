const fs=require('fs');
const vm=require('vm');
const code=fs.readFileSync(require.resolve('../../../frontend/qr-photo-verify.html'),'utf8').split('<script>').pop().split('</script>')[0];

test.each([[true,true,0],[true,false,0],[false,true,1],[false,false,-1],[null,null,-1]])(
  'QR selection primary %s secondary %s',async(primary,bdx,selected)=>{
    const nodes={};
    const el=id=>nodes[id]??={classList:{add(){},remove(){}},addEventListener(){}};
    const cards=['primary','bdx'].map(gateway=>({
      dataset:{gateway},querySelector:x=>el(gateway+x),
      setAttribute(k,v){this[k]=v},addEventListener(_,fn){this.click=fn}
    }));
    const response={ok:true,price:80,bdxPrice:63,balance:0,allowed:true,available:{primary,bdx}};
    const api=jest.fn(async()=>({ok:primary!==null,json:async()=>response}));
    vm.runInNewContext(code,{ABC:{api},document:{querySelectorAll:()=>cards,getElementById:el},setTimeout:fn=>fn()});
    await new Promise(resolve=>setImmediate(resolve));
    expect(el('goBtn').disabled).toBe(selected===-1);
    cards.forEach((card,i)=>{
      const available=i?bdx:primary;
      expect(card.disabled).toBe(!available);
      expect(card['aria-pressed']).toBe(String(selected===i));
      expect(card.dataset.state).toBe(available===null?'unknown':available?'on':'off');
    });
    cards[1].click();
    expect(cards[1]['aria-pressed']).toBe(String(!!bdx));
    expect(api.mock.calls.every(([url])=>url==='/qr-verify/price')).toBe(true);
  });


test('visible tab follows provider outage and recovery with GET only',async()=>{
  const nodes={};
  const el=id=>nodes[id]??={classList:{add(){},remove(){}},addEventListener(){}};
  const cards=['primary','bdx'].map(gateway=>({
    dataset:{gateway},querySelector:x=>el(gateway+x),
    setAttribute(k,v){this[k]=v},addEventListener(_,fn){this.click=fn}
  }));
  let tick, time=1000, up=true;
  const api=jest.fn(async()=>({ok:true,json:async()=>({ok:true,allowed:true,price:80,bdxPrice:65,
    available:{primary:up,bdx:true},state:{primary:up?'ready':'down',bdx:'ready'}})}));
  vm.runInNewContext(code,{ABC:{api},document:{querySelectorAll:()=>cards,getElementById:el,addEventListener(){}},
    window:{setInterval:fn=>{tick=fn;}},Date:{now:()=>time}});
  await new Promise(resolve=>setImmediate(resolve));
  for (up of [false,true]) {
    time+=60000;
    tick();
    await new Promise(resolve=>setImmediate(resolve));
    expect(cards[0].disabled).toBe(!up);
    expect(cards[1]['aria-pressed']).toBe('true');
  }
  expect(api.mock.calls).toEqual(Array(3).fill(['/qr-verify/price']));
});
