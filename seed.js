const fs=require('fs'),bcrypt=require('bcryptjs');
const NAMES=['Amal','Bilel','Chaima','Dhia','Eya','Firas','Ghada','Hedi','Ines','Jawher','Karim','Lina'];
const SCH=['Abou El Kacem Chebbi','Ibn Khaldoun','Tahar Haddad','Ibn Sina','Al Farabi'];
const ROLES=['admin','directeur','enseignant','comptable','parent','eleve'];
// Données pédagogiques de démonstration (toutes fictives)
const CLASSES=[['CP','1re année',6],['CE1','2e année',4],['CE2','3e année',5]];
const SUBJECTS=[['Arabe',3],['Mathématiques',3],['Français',2],['Éveil scientifique',2],['Éducation islamique',1],['Éducation physique',1]];
const TEACHERS=['Sami','Leila','Mourad','Nour','Rania','Walid'];       // 1 enseignant par matière
const MAXH=[12,12,8,8,4,6];                                            // charge maximale (h/semaine)
const ROOMS=[['Salle 1',30],['Salle 2',30],['Salle 3',30],['Salle 4',25],['Gymnase',60]];
const rnd=n=>Math.floor(Math.random()*n);

// Exécute fn dans une transaction « au nom » d'une école (la RLS s'applique aussi au seed)
async function asSchool(pool,sid,fn){const c=await pool.connect();try{await c.query('BEGIN');await c.query("select set_config('app.school_id',$1,true)",[String(sid)]);await fn(c);await c.query('COMMIT')}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}

// Ajoute classes, matières, enseignants, salles et emploi du temps à une école qui n'en a pas encore.
// Idempotent : ne fait rien si l'école a déjà des classes (utile pour la base Render déjà remplie).
async function seedAcademic(pool,sid,tag){
  await asSchool(pool,sid,async c=>{
    if((await c.query('select 1 from classes limit 1')).rowCount)return;
    const cls=[],sub=[],tea=[],room=[];
    for(const[n,l,cap]of CLASSES)cls.push((await c.query('insert into classes(school_id,name,level,capacity) values($1,$2,$3,$4) returning id',[sid,n,l,cap])).rows[0].id);
    for(const[n,k]of SUBJECTS)sub.push((await c.query('insert into subjects(school_id,name,coef) values($1,$2,$3) returning id',[sid,n,k])).rows[0].id);
    for(let i=0;i<TEACHERS.length;i++)tea.push((await c.query('insert into teachers(school_id,name,subject_id,max_hours) values($1,$2,$3,$4) returning id',[sid,`${tag.toUpperCase()}-${TEACHERS[i]}`,sub[i],MAXH[i]])).rows[0].id);
    for(const[n,cap]of ROOMS)room.push((await c.query('insert into rooms(school_id,name,capacity) values($1,$2,$3) returning id',[sid,n,cap])).rows[0].id);
    // Emploi du temps sans conflit : la matière s de la classe k a lieu le jour ((s+k) mod 5)+1,
    // à 8 h, 10 h ou 14 h selon s ; chaque classe a sa salle, le sport a lieu au gymnase.
    for(let k=0;k<cls.length;k++)for(let s=0;s<sub.length;s++){
      const h=[8,10,14][s%3];
      await c.query('insert into timetable(school_id,class_id,subject_id,teacher_id,room_id,day,start_h,end_h) values($1,$2,$3,$4,$5,$6,$7,$8)',
        [sid,cls[k],sub[s],tea[s],s===5?room[4]:room[k],((s+k)%5)+1,h,h+2]);
    }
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
        for(const [ty,ti,cl,d] of [['Devoir','Maths p.42','CP','2026-11-18'],['Contrôle','Dictée','CE1','2026-11-20'],['Examen','Examen trimestriel','CE2','2026-12-08']])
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
