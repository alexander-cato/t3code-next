FROM node:26-slim
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches ./patches
COPY infra/connect/package.json ./infra/connect/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/shared/package.json ./packages/shared/package.json

RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --frozen-lockfile --prod --filter @t3tools/connect...

COPY packages/contracts/src ./packages/contracts/src
COPY packages/shared/src ./packages/shared/src
COPY infra/connect/src ./infra/connect/src

ENV NODE_ENV=production
ENV CONNECT_HOST=0.0.0.0
ENV CONNECT_PORT=8787
ENV CONNECT_DATA_DIR=/data

RUN mkdir /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "infra/connect/src/cli.ts", "start"]
