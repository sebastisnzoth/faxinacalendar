const http=require('node:http'),crypto=require('node:crypto'),fs=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const db=new DatabaseSync(process.env.DB_PATH||'faxina.db');
db.exec('PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY,name TEXT NOT NULL); CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY,title TEXT NOT NULL,date TEXT NOT NULL,start TEXT NOT NULL,end TEXT NOT NULL,notes TEXT NOT NULL DEFAULT ""); CREATE TABLE IF NOT EXISTS assignments(task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,PRIMARY KEY(task_id,employee_id));'.replace('DEFAULT ""',"DEFAULT ''"));
const sessions=new Map();
const password=process.env.ADMIN_PASSWORD;
const user=process.env.ADMIN_USER||'adminfaxina';
const equal=(a,b)=>crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(),crypto.createHash('sha256').update(b).digest());
http.createServer(async(req,res)=>{
const url=new URL(req.url,'http://localhost'),p=url.pathname;
const token=(req.headers.cookie||'').match(/(?:^|; )session=([a-f0-9]+)/)?.[1];
const admin=!!token&&(sessions.get(token)||0)>Date.now();
res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data))};
try{
if(p==='/'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(__dirname+'/index.html'))}
if(p==='/api/data'&&req.method==='GET')return send(200,{admin,employees:db.prepare('SELECT * FROM employees ORDER BY name').all(),tasks:db.prepare('SELECT * FROM tasks ORDER BY date,start').all().map(t=>({...t,people:db.prepare('SELECT employee_id FROM assignments WHERE task_id=?').all(t.id).map(a=>a.employee_id)}))});
if(req.method!=='POST')return send(404,{error:'Não encontrado'});
if(req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Origem inválida'});
let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>64000)return send(413,{error:'Muito grande'})}const d=JSON.parse(raw||'{}');
if(p==='/api/login'){if(!password||!equal(String(d.user),user)||!equal(String(d.password),password))return send(401,{error:'Credenciais inválidas'});const t=crypto.randomBytes(32).toString('hex');sessions.set(t,Date.now()+8*3600000);res.setHeader('Set-Cookie','session='+t+'; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800'+(process.env.COOKIE_SECURE==='1'?'; Secure':''));return send(200,{ok:true})}
if(!admin)return send(401,{error:'Acesso restrito'});
if(p==='/api/logout'){sessions.delete(token);res.setHeader('Set-Cookie','session=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict');return send(200,{ok:true})}
if(p==='/api/employee'){const name=String(d.name||'').trim();if(!name||name.length>100)return send(400,{error:'Nome inválido'});if(d.id)db.prepare('UPDATE employees SET name=? WHERE id=?').run(name,d.id);else db.prepare('INSERT INTO employees(name) VALUES (?)').run(name)}
else if(p==='/api/delete-employee')db.prepare('DELETE FROM employees WHERE id=?').run(d.id);
else if(p==='/api/delete-task')db.prepare('DELETE FROM tasks WHERE id=?').run(d.id);
else if(p==='/api/task'){if(!String(d.title||'').trim()||!/^\d{4}-\d{2}-\d{2}$/.test(d.date)||![d.start,d.end].every(x=>/^([01]\d|2[0-3]):[0-5]\d$/.test(x))||d.end<=d.start||!Array.isArray(d.people)||!d.people.length)return send(400,{error:'Preencha os dados e selecione funcionários'});db.exec('BEGIN');try{const values=[String(d.title).slice(0,200),d.date,d.start,d.end,String(d.notes||'').slice(0,2000)];let id=d.id;if(id)db.prepare('UPDATE tasks SET title=?,date=?,start=?,end=?,notes=? WHERE id=?').run(...values,id);else id=Number(db.prepare('INSERT INTO tasks(title,date,start,end,notes) VALUES (?,?,?,?,?)').run(...values).lastInsertRowid);db.prepare('DELETE FROM assignments WHERE task_id=?').run(id);for(const e of new Set(d.people))db.prepare('INSERT INTO assignments VALUES (?,?)').run(id,e);db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}}
else return send(404,{error:'Não encontrado'});send(200,{ok:true});
}catch(e){send(400,{error:'Não foi possível concluir a operação'})}
}).listen(Number(process.env.PORT||3000),'0.0.0.0');
