FROM node:22-alpine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4180
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY apps ./apps
COPY packages ./packages
COPY README.md ./
COPY docs ./docs

USER node
EXPOSE 4180
CMD ["npm", "start"]
