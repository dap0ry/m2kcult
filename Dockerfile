# syntax=docker/dockerfile:1
# Imagen de M2KCULT para el servidor de casa (Coolify). En Vercel este archivo no se usa.
# HTML estático + las funciones de api/ (cuentas en Postgres/Neon y correos con Brevo), servidos por un Node pequeño
# sin dependencias (docker/server.js) que imita a Vercel: cleanUrls, trailingSlash: false, cabeceras y la firma
# (req, res) de las funciones. Node 24 como el proyecto de Vercel.

# 1) Dependencias de producción (solo «pg»; dotenv y playwright son de los scripts locales).
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# 2) Imagen final. Los ficheros son de root y solo lectura para el usuario «node» que ejecuta el servidor.
FROM node:24-alpine AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 CANONICAL_HOST=www.m2kcult.es
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY api ./api
COPY css ./css
COPY js ./js
COPY assets ./assets
COPY *.html ./
COPY docker/server.js ./server.js
# Vercel Web Analytics solo existe en Vercel (/_vercel/insights/script.js). Aquí se quitan sus 2 líneas del HTML
# para que el navegador no pida un script que daría 404. El HTML del repo no cambia.
RUN sed -i -e '/window\.va = window\.va/d' -e '/_vercel\/insights/d' /app/*.html \
    && ! grep -q '_vercel' /app/*.html \
    && node --check server.js \
    && node -e "require('pg')"
USER node
EXPOSE 3000
# /healthz responde sin tocar la base de datos. node:alpine trae wget (busybox) para el health check de Docker/Coolify.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server.js"]
