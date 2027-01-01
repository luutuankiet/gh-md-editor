FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY index.mjs auth.mjs roadmaps.mjs learner.mjs stand-ins.mjs vectors.mjs ./
USER node
CMD ["node", "index.mjs"]
