-- =====================================================================
-- Classéo – schéma PostgreSQL (exécuté à chaque démarrage, idempotent)
-- Règle d'or : chaque table métier porte school_id + Row Level Security.
-- =====================================================================
CREATE TABLE IF NOT EXISTS schools(id SERIAL PRIMARY KEY,name VARCHAR(200) NOT NULL,status VARCHAR(20) DEFAULT 'trial',plan VARCHAR(20) DEFAULT 'basic',subscription_end DATE);
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,school_id INT REFERENCES schools(id),email VARCHAR(200) UNIQUE NOT NULL,password_hash TEXT NOT NULL,role VARCHAR(20) NOT NULL,student_id INT);
CREATE TABLE IF NOT EXISTS students(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),matricule VARCHAR(20) NOT NULL,name VARCHAR(200) NOT NULL,cl VARCHAR(10) NOT NULL,fee INT DEFAULT 900,avg_grade NUMERIC(4,1) DEFAULT 0,prev_avg NUMERIC(4,1) DEFAULT 0,abs_count INT DEFAULT 0,origin VARCHAR(50),enrolled_year INT DEFAULT 2026,status VARCHAR(10) DEFAULT 'active',deleted_at TIMESTAMP,UNIQUE(school_id,matricule));
CREATE TABLE IF NOT EXISTS payments(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),student_id INT NOT NULL REFERENCES students(id),amt INT NOT NULL,mode VARCHAR(30),date DATE DEFAULT CURRENT_DATE);
CREATE TABLE IF NOT EXISTS events(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),type VARCHAR(20),title VARCHAR(200),cl VARCHAR(10),date DATE);
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),student_id INT REFERENCES students(id),subject VARCHAR(200),body TEXT,sender VARCHAR(100),created_at TIMESTAMP DEFAULT now());
CREATE TABLE IF NOT EXISTS audit_log(id SERIAL PRIMARY KEY,school_id INT,user_id INT,action VARCHAR(50),detail TEXT,created_at TIMESTAMP DEFAULT now());

-- Correction : suppression logique des devoirs / contrôles / examens
ALTER TABLE events ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

-- ---------- Entités pédagogiques ----------
CREATE TABLE IF NOT EXISTS classes(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),name VARCHAR(10) NOT NULL,level VARCHAR(30),capacity INT NOT NULL DEFAULT 25 CHECK(capacity>0),deleted_at TIMESTAMP);
CREATE TABLE IF NOT EXISTS subjects(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),name VARCHAR(80) NOT NULL,coef NUMERIC(3,1) NOT NULL DEFAULT 1 CHECK(coef>0),deleted_at TIMESTAMP);
CREATE TABLE IF NOT EXISTS teachers(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),name VARCHAR(120) NOT NULL,subject_id INT REFERENCES subjects(id),max_hours INT NOT NULL DEFAULT 18 CHECK(max_hours>0),deleted_at TIMESTAMP);
CREATE TABLE IF NOT EXISTS rooms(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),name VARCHAR(60) NOT NULL,capacity INT NOT NULL DEFAULT 30 CHECK(capacity>0),deleted_at TIMESTAMP);
-- Emploi du temps à la tunisienne : day 1 = lundi … 6 = samedi ; 6 séances fixes de 1 h 30 par jour
--   S1 08:30-10:00 · S2 10:10-11:40 · S3 11:50-13:20 · S4 13:30-15:00 · S5 15:10-16:40 · S6 16:50-18:20
--   kind = type de séance : Cours, TD (travaux dirigés) ou TP (travaux pratiques)
CREATE TABLE IF NOT EXISTS timetable(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),class_id INT NOT NULL REFERENCES classes(id),subject_id INT NOT NULL REFERENCES subjects(id),teacher_id INT NOT NULL REFERENCES teachers(id),room_id INT NOT NULL REFERENCES rooms(id),day SMALLINT NOT NULL CHECK(day BETWEEN 1 AND 6),seance SMALLINT CHECK(seance BETWEEN 1 AND 6),kind VARCHAR(10) NOT NULL DEFAULT 'Cours' CHECK(kind IN ('Cours','TD','TP')),start_h SMALLINT,end_h SMALLINT,deleted_at TIMESTAMP);
-- Migration des bases existantes (ancien modèle en heures -> séances) ; start_h/end_h ne servent plus
ALTER TABLE timetable ADD COLUMN IF NOT EXISTS seance SMALLINT CHECK(seance BETWEEN 1 AND 6);
ALTER TABLE timetable ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'Cours' CHECK(kind IN ('Cours','TD','TP'));
ALTER TABLE timetable ALTER COLUMN start_h DROP NOT NULL;
ALTER TABLE timetable ALTER COLUMN end_h DROP NOT NULL;
-- Évaluations à la tunisienne : « Devoir de synthèse » a besoin de plus de 20 caractères
ALTER TABLE events ALTER COLUMN type TYPE VARCHAR(30);

-- Suivi des migrations de démonstration déjà appliquées (par école)
CREATE TABLE IF NOT EXISTS seed_meta(school_id INT NOT NULL REFERENCES schools(id),key VARCHAR(40) NOT NULL,done_at TIMESTAMP DEFAULT now(),PRIMARY KEY(school_id,key));

-- Unicité par école (le même nom peut exister dans deux écoles différentes)
CREATE UNIQUE INDEX IF NOT EXISTS u_classes ON classes(school_id,name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS u_subjects ON subjects(school_id,name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS u_rooms ON rooms(school_id,name) WHERE deleted_at IS NULL;

-- Index sur school_id (performance quand il y a beaucoup d'écoles et d'utilisateurs)
CREATE INDEX IF NOT EXISTS i_st ON students(school_id);CREATE INDEX IF NOT EXISTS i_pa ON payments(school_id,student_id);CREATE INDEX IF NOT EXISTS i_ms ON messages(school_id,student_id);
CREATE INDEX IF NOT EXISTS i_ev ON events(school_id,date);CREATE INDEX IF NOT EXISTS i_au ON audit_log(school_id,created_at);
CREATE INDEX IF NOT EXISTS i_cl ON classes(school_id);CREATE INDEX IF NOT EXISTS i_su ON subjects(school_id);CREATE INDEX IF NOT EXISTS i_te ON teachers(school_id);CREATE INDEX IF NOT EXISTS i_ro ON rooms(school_id);
CREATE INDEX IF NOT EXISTS i_tt ON timetable(school_id,day,seance);

-- Row Level Security : deuxième barrière côté base (FORCE = s'applique aussi au propriétaire des tables)
DO $$ DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['students','payments','events','messages','audit_log','classes','subjects','teachers','rooms','timetable','seed_meta'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('DROP POLICY IF EXISTS tenant ON %I',t);
 EXECUTE format('CREATE POLICY tenant ON %I USING (school_id=NULLIF(current_setting(''app.school_id'',true),'''')::int) WITH CHECK (school_id=NULLIF(current_setting(''app.school_id'',true),'''')::int)',t);
END LOOP; END $$;

CREATE OR REPLACE VIEW v_students AS SELECT * FROM students WHERE deleted_at IS NULL;
