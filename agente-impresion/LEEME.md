# Agente de impresión · Caja Vinito

Corre en la **PC principal** de cada local. Cada 3 segundos le pregunta al sistema si hay algo para imprimir:

- **Sector 1** (vinos, café, bebidas, botellas, precuentas, cierres de mesa, operaciones de caja) → comandera de la PC principal, por **USB**.
- **Sector 2** (platos de cocina) → comandera de cocina, por la **red** (switch).

Si la PC principal está apagada o sin internet, nada se pierde: los tickets quedan en la cola y salen cuando vuelve (hasta 6 horas).

## Instalación (una sola vez por local)

1. **Node.js**: instalar la versión LTS desde https://nodejs.org (siguiente, siguiente, finalizar).
2. **Copiar esta carpeta** a la PC principal, por ejemplo en `C:\vinito-impresion`.
3. **Compartir la comandera USB**: Panel de control → Dispositivos e impresoras → clic derecho en la TM-T20 → Propiedades de impresora → pestaña Compartir → tildar "Compartir esta impresora" con el nombre **COMANDERA**.
4. **IP de la comandera de cocina**: apagar la TM-T20 de cocina, mantener apretado el botón FEED y prenderla: imprime una hoja con su IP (IP Address). Anotarla.
5. **Configurar**: copiar `config.ejemplo.json` como `config.json` y completar:
   - `token`: el valor de `CAJA_PRINT_TOKEN` cargado en Railway.
   - `local`: `Wheelwright` o `Pichincha`.
   - `cocina.ip`: la IP del paso 4.
6. **Probar**: doble clic en `prueba.bat`. Tiene que salir un ticket "PRUEBA" en cada comandera, con tildes.
   - Si la de USB imprime símbolos raros: en las propiedades de la impresora cambiar el controlador por **Generic / Text Only** y volver a probar.
7. **Que arranque solo**: apretar Windows+R, escribir `shell:startup`, Enter, y en esa carpeta crear un acceso directo a `iniciar.bat`.

## Uso diario

Al prender la PC se abre una ventana negra "Impresion Vinito": **no cerrarla** (se puede minimizar). Ahí se ve cada ticket que sale y cualquier error.


## Sonido

La comandera de cocina (Sector 2) suena al imprimir cada ticket. Para apagarlo, poné `"sonido": false` en esa impresora de `config.json`; para que suene otra, `"sonido": true`.
