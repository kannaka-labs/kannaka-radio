// Guardian: the ban ladder and the probe patterns added after the 2026-11-16 scan.
const assert=require("assert");process.env.GUARDIAN_STRIKES_FILE=require("os").tmpdir()+"/g-strikes-test.json";
const g=require("../scripts/constellation-guardian.js");const m={};const t=1e12;
assert.equal(g.nextRung(m,"a",t).rung.set,"kannaka_threats");
assert.equal(g.nextRung(m,"a",t+7200e3).rung.set,"kannaka_threats_day");
assert.equal(g.nextRung(m,"a",t+2*864e5).rung.set,"kannaka_threats_week");
assert.equal(g.nextRung(m,"a",t+9*864e5).rung.ttlS,7*86400);
assert.equal(g.nextRung(m,"b",t).n,1);
assert.equal(g.nextRung(m,"a",t+9*864e5+g.STRIKE_MEMORY_MS).n,1,"forgiven after 30 quiet days");
assert.equal(g.pruneStrikes({x:{n:2,last:0}},g.STRIKE_MEMORY_MS),1);
const hit=p=>g.SCANNER_PATTERNS.some(r=>r.test(p));
for(const p of ["/%2e%2e/%2e%2e/etc/passwd","/album/x/file/..%2f..%2fapp.js","/album/x/file/..%5capp.js","/%3Cimg%20src=x%20onerror=alert(1)%3E","/album/%3Cscript%3Ealert(1)%3C%2Fscript%3E","/agent/audit-history?limit=1;SELECT","/api/x?name=../../../../etc/passwd","/a?t=%7B%7B7*7%7D%7D"]) assert.ok(hit(p),"should flag "+p);
for(const p of ["/","/api/state","/api/hrm/remote?path=status&url=http://170.9.238.136","/album/anHlHrI4ymdVqY6rTMD6iA/file/01%20-%20Song.mp3","/api/markets?status=open&limit=20","/stream","/api/library?select=1","/api/similar?track=union%20station"]) assert.ok(!hit(p),"should not flag "+p);
// 2026-12-05: answered presence beats count on their own, with a far higher limit.
assert.equal(g.bucketFor("/api/presence/beat",200),"presence");
assert.equal(g.bucketFor("/api/presence/beat?x=1",204),"presence");
assert.equal(g.bucketFor("/api/presence/beat",429),"all","a refused beat still counts toward flood");
assert.equal(g.bucketFor("/api/presence/beats",200),"all");
assert.equal(g.bucketFor("/api/city/look",200),"all");
assert.ok(g.RULES.presence.threshold>=5*g.RULES.flood.threshold);
// 2026-12-26: a file that was served counts on its own; one visit to the city is a page of files.
assert.equal(g.bucketFor("/assets/index-Ab3_x9Qz.js",200,"GET"),"files");
assert.equal(g.bucketFor("/agents/kannaka-wardrobe.glb?v=3",304,"GET"),"files");
assert.equal(g.bucketFor("/vision/hand_landmarker.task",206,"GET"),"files");
assert.equal(g.bucketFor("/assets/index.js",404,"GET"),"all","a file that is not there still counts toward flood");
assert.equal(g.bucketFor("/assets/index.js",200,"POST"),"all","only a GET is a served file");
assert.equal(g.bucketFor("/assets/index.js",200),"all","without a method a file is not assumed");
assert.equal(g.bucketFor("/api/city/voice/12.mp3",200,"GET"),"all","nothing under /api is a file");
assert.equal(g.bucketFor("/api/city/look",200,"GET"),"all");
assert.equal(g.bucketFor("/.env",200,"GET"),"all");
assert.equal(g.bucketFor("/wp-login.php",200,"GET"),"all");
assert.equal(g.bucketFor("/index.html?x=a.js",200,"GET"),"all","a query that names a file is not a file");
assert.ok(g.RULES.files.threshold>=5*g.RULES.flood.threshold);
assert.ok(!g.ALLOWLIST.has(""),"an empty GUARDIAN_ALLOWLIST adds nothing");
console.log("guardian tests ok");
