--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: conf_shape; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA conf_shape;


--
-- Name: f_definer(); Type: FUNCTION; Schema: conf_shape; Owner: -
--

CREATE FUNCTION conf_shape.f_definer() RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$select count(*) from conf_shape.closed$$;


--
-- Name: f_invoker(); Type: FUNCTION; Schema: conf_shape; Owner: -
--

CREATE FUNCTION conf_shape.f_invoker() RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$select count(*) from conf_shape.closed$$;


--
-- Name: f_shut(); Type: FUNCTION; Schema: conf_shape; Owner: -
--

CREATE FUNCTION conf_shape.f_shut() RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$select count(*) from conf_shape.closed$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: closed; Type: TABLE; Schema: conf_shape; Owner: -
--

CREATE TABLE conf_shape.closed (
    id integer NOT NULL,
    secret text
);


--
-- Name: cols; Type: TABLE; Schema: conf_shape; Owner: -
--

CREATE TABLE conf_shape.cols (
    id integer NOT NULL,
    seen text,
    hidden text
);


--
-- Name: forced; Type: TABLE; Schema: conf_shape; Owner: -
--

CREATE TABLE conf_shape.forced (
    id integer NOT NULL
);

ALTER TABLE ONLY conf_shape.forced FORCE ROW LEVEL SECURITY;


--
-- Name: m_all; Type: MATERIALIZED VIEW; Schema: conf_shape; Owner: -
--

CREATE MATERIALIZED VIEW conf_shape.m_all AS
 SELECT closed.id
   FROM conf_shape.closed
  WITH NO DATA;


--
-- Name: open_one; Type: TABLE; Schema: conf_shape; Owner: -
--

CREATE TABLE conf_shape.open_one (
    id integer NOT NULL
);


--
-- Name: v_bare; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_bare WITH (security_invoker='true') AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_barrier; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_barrier WITH (security_barrier='true', security_invoker=yes) AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_check; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_check WITH (security_invoker='true') AS
 SELECT closed.id
   FROM conf_shape.closed
  WHERE (closed.id < 100)
  WITH LOCAL CHECK OPTION;


--
-- Name: v_off; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_off WITH (security_invoker='false') AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_on; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_on WITH (security_invoker='on') AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_one; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_one WITH (security_invoker='1') AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_true; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_true WITH (security_invoker='true') AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_over; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_over AS
 SELECT v_true.id
   FROM conf_shape.v_true;


--
-- Name: v_plain; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_plain AS
 SELECT closed.id
   FROM conf_shape.closed;


--
-- Name: v_over_inv; Type: VIEW; Schema: conf_shape; Owner: -
--

CREATE VIEW conf_shape.v_over_inv WITH (security_invoker='true') AS
 SELECT v_plain.id
   FROM conf_shape.v_plain;


--
-- Name: closed closed_pkey; Type: CONSTRAINT; Schema: conf_shape; Owner: -
--

ALTER TABLE ONLY conf_shape.closed
    ADD CONSTRAINT closed_pkey PRIMARY KEY (id);


--
-- Name: cols cols_pkey; Type: CONSTRAINT; Schema: conf_shape; Owner: -
--

ALTER TABLE ONLY conf_shape.cols
    ADD CONSTRAINT cols_pkey PRIMARY KEY (id);


--
-- Name: forced forced_pkey; Type: CONSTRAINT; Schema: conf_shape; Owner: -
--

ALTER TABLE ONLY conf_shape.forced
    ADD CONSTRAINT forced_pkey PRIMARY KEY (id);


--
-- Name: open_one open_one_pkey; Type: CONSTRAINT; Schema: conf_shape; Owner: -
--

ALTER TABLE ONLY conf_shape.open_one
    ADD CONSTRAINT open_one_pkey PRIMARY KEY (id);


--
-- Name: cols all; Type: POLICY; Schema: conf_shape; Owner: -
--

CREATE POLICY "all" ON conf_shape.cols FOR SELECT USING (true);


--
-- Name: closed; Type: ROW SECURITY; Schema: conf_shape; Owner: -
--

ALTER TABLE conf_shape.closed ENABLE ROW LEVEL SECURITY;

--
-- Name: cols; Type: ROW SECURITY; Schema: conf_shape; Owner: -
--

ALTER TABLE conf_shape.cols ENABLE ROW LEVEL SECURITY;

--
-- Name: closed first; Type: POLICY; Schema: conf_shape; Owner: -
--

CREATE POLICY first ON conf_shape.closed FOR SELECT TO authenticated USING ((id = 1));


--
-- Name: forced; Type: ROW SECURITY; Schema: conf_shape; Owner: -
--

ALTER TABLE conf_shape.forced ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA conf_shape; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA conf_shape TO anon;
GRANT USAGE ON SCHEMA conf_shape TO authenticated;
GRANT USAGE ON SCHEMA conf_shape TO service_role;


--
-- Name: FUNCTION f_shut(); Type: ACL; Schema: conf_shape; Owner: -
--

REVOKE ALL ON FUNCTION conf_shape.f_shut() FROM PUBLIC;


--
-- Name: TABLE closed; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.closed TO anon;
GRANT SELECT ON TABLE conf_shape.closed TO authenticated;


--
-- Name: TABLE cols; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.cols TO authenticated;


--
-- Name: COLUMN cols.id; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT(id) ON TABLE conf_shape.cols TO anon;


--
-- Name: COLUMN cols.seen; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT(seen) ON TABLE conf_shape.cols TO anon;


--
-- Name: TABLE forced; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.forced TO anon;
GRANT SELECT ON TABLE conf_shape.forced TO authenticated;


--
-- Name: TABLE m_all; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.m_all TO anon;
GRANT SELECT ON TABLE conf_shape.m_all TO authenticated;


--
-- Name: TABLE open_one; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.open_one TO anon;
GRANT SELECT ON TABLE conf_shape.open_one TO authenticated;


--
-- Name: TABLE v_bare; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_bare TO anon;
GRANT SELECT ON TABLE conf_shape.v_bare TO authenticated;


--
-- Name: TABLE v_barrier; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_barrier TO anon;
GRANT SELECT ON TABLE conf_shape.v_barrier TO authenticated;


--
-- Name: TABLE v_check; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_check TO anon;
GRANT SELECT ON TABLE conf_shape.v_check TO authenticated;


--
-- Name: TABLE v_off; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_off TO anon;
GRANT SELECT ON TABLE conf_shape.v_off TO authenticated;


--
-- Name: TABLE v_on; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_on TO anon;
GRANT SELECT ON TABLE conf_shape.v_on TO authenticated;


--
-- Name: TABLE v_one; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_one TO anon;
GRANT SELECT ON TABLE conf_shape.v_one TO authenticated;


--
-- Name: TABLE v_true; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_true TO anon;
GRANT SELECT ON TABLE conf_shape.v_true TO authenticated;


--
-- Name: TABLE v_over; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_over TO anon;
GRANT SELECT ON TABLE conf_shape.v_over TO authenticated;


--
-- Name: TABLE v_plain; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_plain TO anon;
GRANT SELECT ON TABLE conf_shape.v_plain TO authenticated;


--
-- Name: TABLE v_over_inv; Type: ACL; Schema: conf_shape; Owner: -
--

GRANT SELECT ON TABLE conf_shape.v_over_inv TO anon;
GRANT SELECT ON TABLE conf_shape.v_over_inv TO authenticated;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: conf_shape; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA conf_shape GRANT SELECT ON TABLES TO authenticated;


--
-- PostgreSQL database dump complete
--
