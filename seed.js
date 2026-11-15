const fs=require('fs'),bcrypt=require('bcryptjs');
const NAMES=['Amal','Bilel','Chaima','Dhia','Eya','Firas','Ghada','Hedi','Ines','Jawher','Karim','Lina'];
const SCH=['Abou El Kacem Chebbi','Ibn Khaldoun','Tahar Haddad','Ibn Sina','Al Farabi'];
const ROLES=['admin','directeur','enseignant','comptable','parent','eleve'];
const rnd=n=>Math.floor(Math.random()*n);
module.exports=async function(pool,seed){
  await pool.query(fs.readFileSync(__dirname+'/schema.sql','utf8'));
  if(!seed||(await pool.query('select 1 from schools limit 1')).rowCount)return;
  const hash=bcrypt.hashSync(process.env.DEMO_PASSWORD||'Demo#2026',10);
  for(let i=0;i<SCH.length;i++){
    const tag='abcde'[i],c=await pool.connect();
    try{
      await c.query('BEGIN');
      const sid=(await c.query("insert into schools(name,status,plan) values($1,'active',$2) returning id",['École '+SCH[i],i%2?'basic':'pro'])).rows[0].id;
      await c.query("select set_config('app.school_id',$1,true)",[String(sid)]);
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
      await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
  }
  console.log('Données de démonstration créées (5 écoles).');
};
