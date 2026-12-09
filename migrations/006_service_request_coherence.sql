-- 006_service_request_coherence.sql
-- FAXINA CALENDAR — corrige un defecto real de integridad que impedía excluir serviços
-- originados por una pendência convertida.
--
-- Defecto auditado (SQLSTATE 23514, detectado por la varredura de limpieza E2E):
--   service_requests.converted_task_id es FK hacia tasks(id) ON DELETE SET NULL y
--   sr_converted_check exige (status <> 'agendado' OR converted_task_id IS NOT NULL).
--   Al excluir el serviço, la acción referencial anulaba el vínculo mientras el status
--   seguía siendo 'agendado', de modo que el CHECK fallaba y revertía la transacción
--   entera. En la API eso se traducía en 500 "Erro interno do servidor." y, en la
--   práctica, ningún serviço convertido podía excluirse.
--
-- Corrección: la pendência SOBREVIVE al serviço (no se pierde histórico) y vuelve a la
-- fila de análisis, que es lo que el negocio necesita cuando un agendamento se cancela.
-- Se conserva el CHECK fuerte —"agendado" sigue implicando que hay serviço— y se añade
-- un trigger BEFORE UPDATE que reacciona a la acción referencial antes de que se evalúe
-- la restricción.
--
-- Aditivo y reversible: no modifica tablas, columnas, índices ni datos existentes.

BEGIN;

CREATE OR REPLACE FUNCTION public.service_requests_keep_coherent() RETURNS trigger AS $fn$
BEGIN
  -- Si el serviço vinculado desaparece (FK ON DELETE SET NULL) o se desvincula a mano,
  -- la pendência no puede seguir declarándose agendada: vuelve a estar em análise.
  -- converted_at se conserva como histórico de la conversión anterior.
  IF NEW.converted_task_id IS NULL AND NEW.status = 'agendado' THEN
    NEW.status := 'em_analise';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS service_requests_keep_coherent ON public.service_requests;
CREATE TRIGGER service_requests_keep_coherent
  BEFORE UPDATE ON public.service_requests
  FOR EACH ROW EXECUTE FUNCTION public.service_requests_keep_coherent();

COMMENT ON FUNCTION public.service_requests_keep_coherent() IS
  'Mantém a coerência de service_requests: se converted_task_id fica NULL (FK ON DELETE SET NULL ao excluir o serviço), uma pendência "agendado" volta a "em_analise". Assim sr_converted_check nunca é violado pela ação referencial.';

COMMENT ON TRIGGER service_requests_keep_coherent ON public.service_requests IS
  'Dispara também para o UPDATE feito pela FK quando se exclui a tarefa convertida.';

COMMIT;
