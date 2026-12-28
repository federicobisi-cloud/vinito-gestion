# Caja Vinito · servidor del local

Con el servidor del local, la caja sigue funcionando aunque se corte internet. Corre en la PC principal del local y la PC de mozos y las comanderas se conectan a ella por la red del local. Cuando hay internet, todo se sube solo a la nube.

## Cómo funciona

- **La PC principal** tiene su propia base de datos (servicio `vinito-pg`) y el sistema (tarea programada "Caja Vinito servidor"). Las dos cosas arrancan solas con Windows, aunque nadie inicie sesión.
- **La PC de mozos** entra a `http://NOMBRE-DE-LA-PC-PRINCIPAL:3000/caja`.
- **El agente de impresión** toma las comandas de `http://localhost:3000`.
- **Lo que se hace en el local** (turnos, mesas, comandas, cobros, movimientos de caja, bajas de stock de vinos) queda en una cola y sube a la nube apenas hay conexión, en el mismo orden en que se hizo.
- **Lo que manda la nube** (usuarios, carta, precios, mesas del plano, mozos, configuración, vinos y su stock) se baja cada medio minuto.
- **El reporte de cierre** lo manda la nube cuando le llega el turno cerrado. Si el turno se cierra sin internet, el mail sale cuando vuelve la conexión.
- **En la nube**, la caja de ese local queda de solo lectura: se ve todo, pero se opera desde el local.
- **Arriba de la caja** aparece "Sin internet · sigue funcionando · N por subir" mientras no hay conexión.

## Instalar (o actualizar)

En la PC principal, abrir PowerShell como administrador y correr:

```
cd $env:TEMP
Invoke-WebRequest https://raw.githubusercontent.com/federicobisi-cloud/vinito-gestion/main/servidor-local/instalar.ps1 -OutFile instalar.ps1 -UseBasicParsing
powershell -ExecutionPolicy Bypass -File instalar.ps1 -Local Wheelwright
```

Para actualizar el sistema más adelante se corre lo mismo. Mantiene la base y el `.env`.

Después de la primera instalación:

1. Copiar el contenido de `token-para-railway.txt` (queda en el escritorio) en la variable **CAJA_SYNC_TOKEN** de Railway, hacer Deploy y borrar el archivo.
2. En la nube no tiene que haber un turno abierto de ese local. Apenas se cierre, el local se conecta solo y pasa a funcionar con su servidor.
3. En la PC de mozos, el acceso directo tiene que apuntar a `http://NOMBRE-DE-LA-PC-PRINCIPAL:3000/caja`.

## Si la PC principal se rompe

En la nube: Configuración → Caja, turnos y mails → Servidor en el local → **Volver a la nube**. La caja de ese local vuelve a usarse desde vinitorosario.com/administracion/caja y el agente de impresión vuelve a `config.json.nube`. Lo que no llegó a subir queda en la base de la PC del local.

## Dónde está cada cosa

- `C:\vinito-local\app`: el sistema y su `.env`, con los tokens.
- `C:\vinito-local\datos`: la base de datos.
- `C:\vinito-local\logs\servidor.log`: el registro del servidor.
- `http://localhost:3000/estado-sync`: el estado de la conexión con la nube.
