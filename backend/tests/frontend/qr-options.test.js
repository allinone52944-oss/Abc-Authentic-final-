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

