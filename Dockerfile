FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY scripts ./scripts
COPY tools ./tools

WORKDIR /workspace

EXPOSE 4177

CMD ["node", "/app/scripts/asset-forge.mjs"]
