import { VirtualClock } from "./clock"
import { FixtureStore, installNetwork } from "./network"
import { loadApps,runDesktop } from "./pipelines"
import labels from "./queries.json"
const clock=new VirtualClock(); clock.install()
const net=installNetwork(clock,new FixtureStore(),null), apps=await loadApps()
const api=await import("../desktop/src/api/server")
const raw=globalThis.fetch
let home=0
globalThis.fetch=async (url,init)=>{
 if(!String(url).includes("recommendations"))return raw(url,init)
 home++
 await new Promise(r=>setTimeout(r,50))
 return Response.json({albums:[],mixes:[{id:"a",title:"mix"}]})
}
const rows=[]
for(const {id,q,split} of labels){
 if(split!=="dev") continue
 clock.reset()
 const row=[]
 for(const query of [q,q.toLowerCase()]){
 net.begin(id,"typical")
 const run=await runDesktop(apps,clock,net,query,{samples:[]})
 const first=run.views.find(v=>v.tracks.length||v.albums.length||v.artists.length)?.at
 home=0
 const start=clock.now
 let delay
 const work=api.loadProviderRecommendations("spotify",new AbortController().signal).then(()=>delay=clock.now-start)
 await clock.run(100);await work
 row.push({playback:net.log.filter(x=>x.kind==="playback").length,dup:net.log.length-new Set(net.log.map(x=>x.key)).size,first,n:net.log.length,home,delay,catalog:net.log.filter(x=>x.kind==="catalog").length})
 }
 rows.push(row)
}
function stats(a){a=a.filter(x=>x!=null).sort((a,b)=>a-b);return [a[Math.floor(a.length/2)],a[Math.floor(a.length*.95)],a.reduce((x,y)=>x+y,0)/a.length]}
console.log(rows.length,stats(rows.map(([a,b])=>a.n+b.n+a.home+b.home)))
for(const i of [0,1])for(const key of Object.keys(rows[0][i]))console.log(i,key,stats(rows.map(row=>row[i][key])))
