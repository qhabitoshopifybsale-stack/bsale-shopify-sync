@echo off
rem Ciclo de sincronización: primero descuenta pedidos web en Bsale, luego copia el stock de Bsale a Shopify.
rem Se programa cada 10 minutos (ver README). Guarda el registro en logs\ciclo.log
cd /d "%~dp0"
if not exist logs mkdir logs
echo ===== %date% %time% ===== >> logs\ciclo.log
node pedidos.mjs >> logs\ciclo.log 2>&1
node sync.mjs >> logs\ciclo.log 2>&1
