# =====================================================================
# Caja Vinito · instalación del servidor del local (PC principal)
# Uso (PowerShell como administrador):
#   powershell -ExecutionPolicy Bypass -File instalar.ps1 -Local Wheelwright
# Se puede correr de nuevo sin problema: lo que ya está hecho lo saltea (sirve también para actualizar).
#
# Qué hace:
#   1. Base de datos PostgreSQL propia en C:\vinito-local (servicio de Windows "vinito-pg", puerto 5433, solo esta PC)
#   2. Baja el sistema de GitHub a C:\vinito-local\app e instala sus dependencias
#   3. Arma C:\vinito-local\app\.env con tokens nuevos (los genera esta PC, nadie los escribe a mano)
#   4. Tarea programada "Caja Vinito servidor": arranca con Windows aunque nadie inicie sesión
#   5. Abre el puerto 3000 en el firewall para la PC de mozos (red del local)
#   6. Pasa el agente de impresión al servidor del local
#   7. Acceso directo "Caja Vinito" en el escritorio apuntando al servidor del local
#   8. Deja en el escritorio "token-para-railway.txt": su contenido va en la variable CAJA_SYNC_TOKEN_<LOCAL> de Railway
# =====================================================================
param(
  [Parameter(Mandatory = $true)][ValidateSet('Wheelwright', 'Pichincha')][string]$Local,
  [string]$Nube = 'https://vinito-gestion-production.up.railway.app',
  [string]$Repo = 'federicobisi-cloud/vinito-gestion',
  [string]$Rama = 'main'
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'

function Paso($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host "   $t" -ForegroundColor Green }
function Token($n) { -join ((48..57) + (65..90) + (97..122) | Get-Random -Count $n | ForEach-Object { [char]$_ }) + -join ((48..57) + (97..122) | Get-Random -Count 16 | ForEach-Object { [char]$_ }) }

$esAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $esAdmin) { Write-Host 'Hay que abrir PowerShell como administrador (clic derecho > Ejecutar como administrador).' -ForegroundColor Red; exit 1 }

$R = 'C:\vinito-local'
$PG = "$R\pgsql\bin"
$DATOS = "$R\datos"
$APP = "$R\app"
$LOGS = "$R\logs"
$NODE = "$env:ProgramFiles\nodejs\node.exe"
$NPM = "$env:ProgramFiles\nodejs\npm.cmd"
New-Item -ItemType Directory -Force -Path $R, $LOGS | Out-Null
if (-not (Test-Path $NODE)) { Write-Host 'Falta Node.js (C:\Program Files\nodejs). Instalalo primero.' -ForegroundColor Red; exit 1 }

# ---------- 1. PostgreSQL ----------
Paso 'Base de datos'
if (-not (Test-Path "$env:windir\System32\vcruntime140.dll")) {
  Write-Host '   Instalando Visual C++ (lo necesita PostgreSQL)...'
  $vc = "$env:TEMP\vc_redist.x64.exe"
  Invoke-WebRequest 'https://aka.ms/vs/17/release/vc_redist.x64.exe' -OutFile $vc -UseBasicParsing
  Start-Process $vc -ArgumentList '/install', '/quiet', '/norestart' -Wait
}
if (-not (Test-Path "$PG\pg_ctl.exe")) {
  $zip = "$env:TEMP\pgsql.zip"
  $bajado = $false
  foreach ($v in '16.8-1', '16.6-1', '16.4-1', '16.2-1') {
    try {
      Write-Host "   Bajando PostgreSQL $v (unos 300 MB)..."
      Invoke-WebRequest "https://get.enterprisedb.com/postgresql/postgresql-$v-windows-x64-binaries.zip" -OutFile $zip -UseBasicParsing
      $bajado = $true; break
    } catch { Write-Host "   No se pudo bajar $v, pruebo otra versión" -ForegroundColor Yellow }
  }
  if (-not $bajado) { throw 'No se pudo bajar PostgreSQL' }
  Write-Host '   Descomprimiendo...'
  & tar.exe -xf $zip -C $R --exclude 'pgsql/pgAdmin 4' --exclude 'pgsql/symbols' --exclude 'pgsql/doc'
  if (-not (Test-Path "$PG\pg_ctl.exe")) { Expand-Archive $zip -DestinationPath $R -Force }
  Remove-Item $zip -ErrorAction SilentlyContinue
}
Ok 'PostgreSQL listo'
if (-not (Test-Path "$DATOS\PG_VERSION")) {
  & "$PG\initdb.exe" -D $DATOS -U postgres -A trust -E UTF8 --locale=C | Out-Null
  Add-Content "$DATOS\postgresql.conf" "`nport = 5433`nlisten_addresses = 'localhost'`n"
  & icacls $DATOS /grant '*S-1-5-20:(OI)(CI)F' /T /Q | Out-Null
  Ok 'Base creada'
}
if (-not (Get-Service vinito-pg -ErrorAction SilentlyContinue)) {
  & "$PG\pg_ctl.exe" register -N vinito-pg -D $DATOS -S auto | Out-Null
}
Start-Service vinito-pg
Start-Sleep 3
$existe = & "$PG\psql.exe" -h localhost -p 5433 -U postgres -Atc "SELECT 1 FROM pg_database WHERE datname='caja'"
if (-not $existe) { & "$PG\psql.exe" -h localhost -p 5433 -U postgres -c 'CREATE DATABASE caja' | Out-Null }
Ok 'Servicio vinito-pg andando'

# ---------- 2. Sistema ----------
Paso 'Sistema de caja'
$zip = "$env:TEMP\vinito-app.zip"
Invoke-WebRequest "https://codeload.github.com/$Repo/zip/refs/heads/$Rama" -OutFile $zip -UseBasicParsing
$tmp = "$env:TEMP\vinito-app"
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $zip -DestinationPath $tmp -Force
$src = Get-ChildItem $tmp -Directory | Select-Object -First 1
New-Item -ItemType Directory -Force -Path $APP | Out-Null
# se reemplaza todo menos .env y node_modules
Get-ChildItem $APP -Force | Where-Object { $_.Name -notin '.env', 'node_modules' } | Remove-Item -Recurse -Force
Copy-Item "$($src.FullName)\*" $APP -Recurse -Force
Remove-Item $zip, $tmp -Recurse -Force -ErrorAction SilentlyContinue
Push-Location $APP
& $NPM install --omit=dev --no-audit --no-fund --loglevel=error
Pop-Location
Ok 'Sistema instalado en C:\vinito-local\app'

# ---------- 3. Configuración ----------
Paso 'Configuración'
$envFile = "$APP\.env"
$envNuevo = -not (Test-Path $envFile)
if ($envNuevo) {
  $sync = Token 32
  @"
CAJA_MODO_LOCAL=$Local
DATABASE_URL=postgresql://postgres@localhost:5433/caja
CAJA_NUBE=$Nube
CAJA_SYNC_TOKEN=$sync
CAJA_PRINT_TOKEN=$(Token 24)
SESSION_SECRET=$(Token 32)
PORT=3000
"@ | Set-Content $envFile -Encoding ASCII
  & icacls $envFile /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
  Ok 'Archivo .env creado con tokens nuevos'
}
$cfg = @{}
Get-Content $envFile | ForEach-Object { if ($_ -match '^([A-Z_]+)=(.*)$') { $cfg[$matches[1]] = $matches[2] } }
$escritorio = [Environment]::GetFolderPath('Desktop')
# la clave para Railway se deja en el escritorio solo la primera vez (en una actualización ya está cargada)
if ($envNuevo) { Set-Content "$escritorio\token-para-railway.txt" $cfg['CAJA_SYNC_TOKEN'] -Encoding ASCII }

# ---------- 4. Arranque automático ----------
Paso 'Arranque automático'
$bat = "$R\servidor.bat"
@"
@echo off
cd /d "$APP"
:inicio
"$NODE" local.js >> "$LOGS\servidor.log" 2>&1
timeout /t 5 /nobreak >nul
goto inicio
"@ | Set-Content $bat -Encoding ASCII
$accion = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$bat`""
$disparo = New-ScheduledTaskTrigger -AtStartup
$ajustes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$quien = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'Caja Vinito servidor' -Action $accion -Trigger $disparo -Settings $ajustes -Principal $quien -Force | Out-Null
# reinicia el servidor con la versión nueva (servidor.bat lo vuelve a levantar solo; si la tarea no corría, se arranca)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*local.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
if ((Get-ScheduledTask -TaskName 'Caja Vinito servidor').State -ne 'Running') { Start-ScheduledTask -TaskName 'Caja Vinito servidor' }
Ok 'Tarea "Caja Vinito servidor" creada y andando'

# ---------- 5. Firewall ----------
Paso 'Red del local'
if (-not (Get-NetFirewallRule -DisplayName 'Caja Vinito' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName 'Caja Vinito' -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Any | Out-Null
}
Ok 'Puerto 3000 abierto para la PC de mozos'

# ---------- 6. Agente de impresión ----------
Paso 'Agente de impresión'
$agCfg = 'C:\vinito-impresion\config.json'
if (Test-Path $agCfg) {
  $j = Get-Content $agCfg -Raw | ConvertFrom-Json
  if ($j.servidor -ne 'http://localhost:3000' -or $j.token -ne $cfg['CAJA_PRINT_TOKEN']) {
    Copy-Item $agCfg "$agCfg.nube" -Force
    $j.servidor = 'http://localhost:3000'
    $j.token = $cfg['CAJA_PRINT_TOKEN']
    [IO.File]::WriteAllText($agCfg, ($j | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
    # iniciar.bat lo vuelve a abrir solo en 5 segundos, ya con el servidor del local
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*agente.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  }
  # versión nueva del agente y arranque oculto (sin ventana que alguien pueda cerrar sin querer)
  Copy-Item "$APP\agente-impresion\agente.js" 'C:\vinito-impresion\agente.js' -Force
  Copy-Item "$APP\agente-impresion\iniciar.bat" 'C:\vinito-impresion\iniciar.bat' -Force
  $vbs = 'C:\vinito-impresion\oculto.vbs'
  Set-Content $vbs 'CreateObject("WScript.Shell").Run "cmd /c cd /d C:\vinito-impresion && iniciar.bat >> agente.log 2>&1", 0, False' -Encoding ASCII
  $inicio = [Environment]::GetFolderPath('Startup')
  if (-not $inicio -or -not (Test-Path $inicio)) { $inicio = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup" }
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$inicio\Impresion Vinito.lnk")
  $lnk.TargetPath = "$env:windir\System32\wscript.exe"
  $lnk.Arguments = "`"$vbs`""
  $lnk.WorkingDirectory = 'C:\vinito-impresion'
  $lnk.Save()
  # se reinicia el agente: se cierran las ventanas viejas y arranca oculto
  Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*iniciar.bat*') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*agente.js*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Process "$env:windir\System32\wscript.exe" -ArgumentList "`"$vbs`""
  Ok 'El agente imprime desde el servidor del local, arranca oculto con Windows (registro: C:\vinito-impresion\agente.log)'
} else { Write-Host '   No está C:\vinito-impresion\config.json: el agente se configura aparte' -ForegroundColor Yellow }

# ---------- 7. Acceso directo ----------
Paso 'Acceso directo'
$chrome = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
if (-not (Test-Path $chrome)) { $chrome = "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe" }
$s = (New-Object -ComObject WScript.Shell).CreateShortcut("$escritorio\Caja Vinito.lnk")
$s.TargetPath = $chrome
$s.Arguments = '--app=http://localhost:3000/caja --start-fullscreen'
$s.IconLocation = "$chrome,0"
$s.Save()
Ok 'Escritorio: "Caja Vinito" abre el servidor del local'

# ---------- listo ----------
Start-Sleep 5
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -like '192.168.*' -or $_.IPAddress -like '10.*' } | Select-Object -First 1).IPAddress
$estado = try { Invoke-RestMethod 'http://localhost:3000/estado-sync' -TimeoutSec 10 } catch { $null }
Write-Host ''
Write-Host '=========================================================' -ForegroundColor Green
Write-Host " Servidor de la caja de Vinito $Local instalado"
Write-Host " PC principal:  http://localhost:3000/caja"
Write-Host " PC de mozos:   http://$($env:COMPUTERNAME):3000/caja   (o http://$($ip):3000/caja)"
if ($estado) { Write-Host " Conexión con la nube: $(if ($estado.online) { 'OK' } else { $estado.error })" }
if ($envNuevo) {
  Write-Host ' Falta: copiar el contenido de token-para-railway.txt (escritorio)'
  Write-Host "        en la variable CAJA_SYNC_TOKEN_$($Local.ToUpperCase()) de Railway y hacer Deploy."
}
Write-Host '=========================================================' -ForegroundColor Green
