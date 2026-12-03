FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src/mcp ./src/mcp
COPY public/shared ./public/shared

USER node

EXPOSE 8080

CMD ["node", "src/mcp/index.js"]
