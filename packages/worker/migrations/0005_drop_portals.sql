-- Portal liveness is tracked solely by open WebSockets inside each device's
-- Durable Object; D1 no longer stores a portals table.
DROP TABLE IF EXISTS portals;
