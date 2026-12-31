-- Sitios ASP.NET: versión de .NET elegida para cada uno.
ALTER TABLE sites ADD COLUMN IF NOT EXISTS dotnet_version text;
