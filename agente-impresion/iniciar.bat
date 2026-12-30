@echo off
title Impresion Vinito
cd /d "%~dp0"
rem usa la ruta completa de Node: recien instalado puede no estar todavia en el PATH
set NODE=node
if exist "%ProgramFiles%\nodejs\node.exe" set NODE="%ProgramFiles%\nodejs\node.exe"
:inicio
%NODE% agente.js
echo El agente se detuvo. Reinicia en 5 segundos...
timeout /t 5 /nobreak >nul
goto inicio
