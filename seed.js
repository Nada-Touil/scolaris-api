const fs=require('fs'),bcrypt=require('bcryptjs');
const NAMES=['Amal','Bilel','Chaima','Dhia','Eya','Firas','Ghada','Hedi','Ines','Jawher','Karim','Lina'];
const SCH=['Abou El Kacem Chebbi','Ibn Khaldoun','Tahar Haddad','Ibn Sina','Al Farabi'];
const ROLES=['admin','directeur','enseignant','comptable','parent','eleve'];
// Données pédagogiques de démonstration (toutes fictives)
const CLASSES=[['CP','1re année',6],['CE1','2e année',4],['CE2','3e année',5]];
const SUBJECTS=[['Arabe',3],['Mathématiques',3],['Français',2],['Éveil scientifique',2],['Éducation islamique',1],['Éducation physique',1]];
const TEACHERS=['Sami','Leila','Mourad','Nour','Rania','Walid'];       // 1 enseignant par matière
const MAXH=[18,18,15,9,9,12];                                          // charge maximale (h/semaine ; 1 séance = 1 h 30)
const ROOMS=[['Salle 1',30],['Salle 2',30],['Salle 3',30],['Laboratoire',25],['Gymnase',60]];
// Séances hebdomadaires de chaque classe, par matière (même ordre que SUBJECTS) : 17 séances = 25 h 30
const WEEK=[['Cours','Cours','TD','TD'],['Cours','Cours','TD','TD'],['Cours','Cours','TD'],['Cours','TP'],['Cours','Cours'],['TP','TP']];
const rnd=n=>Math.floor(Math.random()*n);

// Exécute fn dans une transaction « au nom » d'une école (la RLS s'applique aussi au seed)
async function asSchool(pool,sid,fn){const c=await pool.connect();try{await c.query('BEGIN');await c.query("select set_config('app.school_id',$1,true)",[String(sid)]);await fn(c);await c.query('COMMIT')}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}

// Emploi du temps complet, placé automatiquement et SANS conflit (algorithme glouton) :
//  - créneaux possibles : lundi → vendredi de S1 à S5, samedi matin S1 et S2 (pas de S6, trop tard pour le primaire) ;
//  - une séance est placée seulement si la classe, l'enseignant et la salle sont libres ;
//  - on évite d'avoir deux fois la même matière le même jour pour une classe ;
//  - salle de la classe pour les cours et TD, laboratoire pour le TP d'éveil, gymnase pour le sport.
function plan(cls,sub,tea,room){
  const SLOTS=[];for(let d=1;d<=6;d++)for(let n=1;n<=(d===6?2:5);n++)SLOTS.push([d,n]);
  const busy=new Set(),out=[],key=(...a)=>a.join(':');
  for(let k=0;k<cls.length;k++){
    // on alterne les matières (Arabe, Maths, Français, …) pour bien répartir la semaine
    const todo=[];for(let i=0;i<4;i++)for(let s=0;s<sub.length;s++)if(WEEK[s][i])todo.push([s,WEEK[s][i]]);
    todo.forEach(([s,kind],i)=>{
      const r=s===5?room[4]:(s===3&&kind==='TP')?room[3]:room[k];
      const ok=(d,n,strict)=>!busy.has(key('c',k,d,n))&&!busy.has(key('t',s,d,n))&&!busy.has(key('r',r,d,n))&&(!strict||!busy.has(key('cs',k,s,d)));
      for(const strict of[true,false]){
        const start=(k*5+i*7)%SLOTS.length;
        for(let j=0;j<SLOTS.length;j++){const[d,n]=SLOTS[(start+j)%SLOTS.length];
          if(ok(d,n,strict)){busy.add(key('c',k,d,n));busy.add(key('t',s,d,n));busy.add(key('r',r,d,n));busy.add(key('cs',k,s,d));
            out.push([cls[k],sub[s],tea[s],r,d,n,kind]);return}}}
    })}
  return out}
const addSlots=async(c,sid,rows)=>{for(const r of rows)await c.query('insert into timetable(school_id,class_id,subject_id,teacher_id,room_id,day,seance,kind) values($1,$2,$3,$4,$5,$6,$7,$8)',[sid,...r])};
const mark=(c,sid,k)=>c.query('insert into seed_meta(school_id,key) values($1,$2) on conflict do nothing',[sid,k]);

// Migration d'une école existante (idempotent) :
// heures -> séances, anciens types d'évaluation -> termes tunisiens, emploi du temps complet (une seule fois).
async function migrate(c,sid){
  await c.query(`update timetable set seance=case when start_h<10 then 1 when start_h<11 then 2 when start_h<13 then 3 when start_h<15 then 4 when start_h<16 then 5 else 6 end where seance is null and start_h is not null`);
  await c.query(`update events set type=case type when 'Devoir' then 'Devoir à la maison' when 'Contrôle' then 'Devoir de contrôle' when 'Examen' then 'Devoir de synthèse' end where type in ('Devoir','Contrôle','Examen')`);
  await c.query(`update events set title='Synthèse du 1er trimestre' where title='Examen trimestriel'`);
  if((await c.query("select 1 from seed_meta where key='edt_complet'")).rowCount)return;   // déjà fait
  const id=async(t,col,v)=>((await c.query(`select id from ${t} where ${col}=$1 and deleted_at is null limit 1`,[v])).rows[0]||{}).id;
  if(!(await id('rooms','name','Laboratoire'))&&await id('rooms','name','Salle 4'))await c.query("update rooms set name='Laboratoire' where name='Salle 4' and deleted_at is null");
  const cls=[],sub=[],tea=[],room=[];
  for(const[n]of CLASSES)cls.push(await id('classes','name',n));
  for(const[n]of SUBJECTS)sub.push(await id('subjects','name',n));
  for(const s of sub)tea.push(s&&await id('teachers','subject_id',s));
  for(const[n]of ROOMS)room.push(await id('rooms','name',n));
  if([...cls,...sub,...tea,...room].some(x=>!x))return mark(c,sid,'edt_complet');   // école personnalisée : on ne touche à rien
  for(let i=0;i<tea.length;i++)await c.query('update teachers set max_hours=$2 where id=$1',[tea[i],MAXH[i]]);
  await c.query('update timetable set deleted_at=now() where deleted_at is null');   // ancien emploi du temps de démo : suppression logique
  await addSlots(c,sid,plan(cls,sub,tea,room));
  await mark(c,sid,'edt_complet');
}

// Ajoute classes, matières, enseignants, salles et emploi du temps à une école qui n'en a pas encore.
// Idempotent : si l'école a déjà des classes, on applique seulement la migration.
async function seedAcademic(pool,sid,tag){
  await asSchool(pool,sid,async c=>{
    if((await c.query('select 1 from classes limit 1')).rowCount)return migrate(c,sid);
    const cls=[],sub=[],tea=[],room=[];
    for(const[n,l,cap]of CLASSES)cls.push((await c.query('insert into classes(school_id,name,level,capacity) values($1,$2,$3,$4) returning id',[sid,n,l,cap])).rows[0].id);
    for(const[n,k]of SUBJECTS)sub.push((await c.query('insert into subjects(school_id,name,coef) values($1,$2,$3) returning id',[sid,n,k])).rows[0].id);
    for(let i=0;i<TEACHERS.length;i++)tea.push((await c.query('insert into teachers(school_id,name,subject_id,max_hours) values($1,$2,$3,$4) returning id',[sid,`${tag.toUpperCase()}-${TEACHERS[i]}`,sub[i],MAXH[i]])).rows[0].id);
    for(const[n,cap]of ROOMS)room.push((await c.query('insert into rooms(school_id,name,capacity) values($1,$2,$3) returning id',[sid,n,cap])).rows[0].id);
    await addSlots(c,sid,plan(cls,sub,tea,room));
    await mark(c,sid,'edt_complet');
    await migrate(c,sid);   // convertit aussi les évaluations créées juste avant
  });
}

module.exports=async function(pool,seed){
  await pool.query(fs.readFileSync(__dirname+'/schema.sql','utf8'));
  if(!seed)return;
  if(!(await pool.query('select 1 from schools limit 1')).rowCount){
    const hash=bcrypt.hashSync(process.env.DEMO_PASSWORD||'Demo#2026',10);
    for(let i=0;i<SCH.length;i++){
      const tag='abcde'[i];
      const sid=(await pool.query("insert into schools(name,status,plan) values($1,'active',$2) returning id",['École '+SCH[i],i%2?'basic':'pro'])).rows[0].id;
      await asSchool(pool,sid,async c=>{
        let first;
        for(let k=0;k<NAMES.length;k++){
          const r=await c.query('insert into students(school_id,matricule,name,cl,avg_grade,prev_avg,abs_count,origin,enrolled_year) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id',
            [sid,'M'+(100+k),tag.toUpperCase()+'-'+NAMES[k],['CP','CE1','CE2'][k%3],(6+Math.random()*12).toFixed(1),(6+Math.random()*12).toFixed(1),rnd(10),['Tunis','Sousse','Ariana'][k%3],2024+k%3]);
          first??=r.rows[0].id;
          for(let t=0;t<rnd(4);t++)await c.query('insert into payments(school_id,student_id,amt,mode,date) values($1,$2,300,$3,$4)',[sid,r.rows[0].id,'Espèces',`2026-${String(9+t).padStart(2,'0')}-05`]);
        }
        for(const [ty,ti,cl,d] of [['Devoir à la maison','Maths p.42','CP','2026-11-18'],['Devoir de contrôle','Dictée','CE1','2026-11-20'],['Devoir de synthèse','Synthèse du 1er trimestre','CE2','2026-12-08']])
          await c.query('insert into events(school_id,type,title,cl,date) values($1,$2,$3,$4,$5)',[sid,ty,ti,cl,d]);
        await c.query("insert into messages(school_id,student_id,subject,body,sender) values($1,$2,'Information','Réunion parents le 25/11.','Administration')",[sid,first]);
        for(const r of ROLES)await c.query('insert into users(school_id,email,password_hash,role,student_id) values($1,$2,$3,$4,$5)',[sid,`${r}@${tag}.tn`,hash,r,['parent','eleve'].includes(r)?first:null]);
      });
    }
    console.log('Données de démonstration créées (5 écoles).');
  }
  // Données pédagogiques : ajoutées aussi aux écoles déjà existantes (migration)
  const schools=(await pool.query('select id from schools order by id')).rows;
  for(let i=0;i<schools.length;i++)await seedAcademic(pool,schools[i].id,'abcdefghijklmnopqrstuvwxyz'[i]||'x');
};
module.exports.plan=plan;   // utilisé par un test de cohérence
