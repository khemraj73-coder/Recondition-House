FROM node:22-alpine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4180
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY apps/recondition-house/server.js apps/recondition-house/api.js ./apps/recondition-house/
COPY apps/recondition-house/public ./apps/recondition-house/public
COPY packages/recondition-house-domain/src ./packages/recondition-house-domain/src

USER node
EXPOSE 4180
CMD ["npm", "start"]
