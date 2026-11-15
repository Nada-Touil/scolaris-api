CREATE TABLE IF NOT EXISTS schools(id SERIAL PRIMARY KEY,name VARCHAR(200) NOT NULL,status VARCHAR(20) DEFAULT 'trial',plan VARCHAR(20) DEFAULT 'basic',subscription_end DATE);
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,school_id INT REFERENCES schools(id),email VARCHAR(200) UNIQUE NOT NULL,password_hash TEXT NOT NULL,role VARCHAR(20) NOT NULL,student_id INT);
CREATE TABLE IF NOT EXISTS students(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),matricule VARCHAR(20) NOT NULL,name VARCHAR(200) NOT NULL,cl VARCHAR(10) NOT NULL,fee INT DEFAULT 900,avg_grade NUMERIC(4,1) DEFAULT 0,prev_avg NUMERIC(4,1) DEFAULT 0,abs_count INT DEFAULT 0,origin VARCHAR(50),enrolled_year INT DEFAULT 2026,status VARCHAR(10) DEFAULT 'active',deleted_at TIMESTAMP,UNIQUE(school_id,matricule));
CREATE TABLE IF NOT EXISTS payments(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),student_id INT NOT NULL REFERENCES students(id),amt INT NOT NULL,mode VARCHAR(30),date DATE DEFAULT CURRENT_DATE);
CREATE TABLE IF NOT EXISTS events(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),type VARCHAR(20),title VARCHAR(200),cl VARCHAR(10),date DATE);
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY,school_id INT NOT NULL REFERENCES schools(id),student_id INT REFERENCES students(id),subject VARCHAR(200),body TEXT,sender VARCHAR(100),created_at TIMESTAMP DEFAULT now());
CREATE TABLE IF NOT EXISTS audit_log(id SERIAL PRIMARY KEY,school_id INT,user_id INT,action VARCHAR(50),detail TEXT,created_at TIMESTAMP DEFAULT now());
CREATE INDEX IF NOT EXISTS i_st ON students(school_id);CREATE INDEX IF NOT EXISTS i_pa ON payments(school_id,student_id);CREATE INDEX IF NOT EXISTS i_ms ON messages(school_id,student_id);
-- Row Level Security : deuxième barrière côté base
DO $$ DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['students','payments','events','messages','audit_log'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('DROP POLICY IF EXISTS tenant ON %I',t);
 EXECUTE format('CREATE POLICY tenant ON %I USING (school_id=NULLIF(current_setting(''app.school_id'',true),'''')::int) WITH CHECK (school_id=NULLIF(current_setting(''app.school_id'',true),'''')::int)',t);
END LOOP; END $$;

CREATE OR REPLACE VIEW v_students AS SELECT * FROM students WHERE deleted_at IS NULL;
