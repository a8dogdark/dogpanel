-- DOGPANEL pasa a ser una plataforma privada: los clientes y sus servicios los crea la administración.
-- Un plan desactivado no se puede asignar a servicios nuevos; los que ya lo usan no cambian.
-- (Las columnas del antiguo registro público se conservan: no se borra ningún dato.)
ALTER TABLE plans ADD COLUMN active boolean NOT NULL DEFAULT true;
