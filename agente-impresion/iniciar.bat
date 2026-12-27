@echo off
title Impresion Vinito
cd /d "%~dp0"
:inicio
node agente.js
echo El agente se detuvo. Reinicia en 5 segundos...
timeout /t 5 /nobreak >nul
goto inicio
