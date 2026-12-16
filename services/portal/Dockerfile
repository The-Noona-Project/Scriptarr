FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/scriptarr-access ./packages/scriptarr-access
COPY packages/scriptarr-logging ./packages/scriptarr-logging
COPY services/portal/package.json services/portal/package.json

RUN npm install --workspace services/portal --include-workspace-root=false

COPY services/portal ./services/portal

WORKDIR /app/services/portal

# Optional display names only. Never use labels to route work or grant access.
ARG SCRIPTARR_MACHINE_LABELS={}
ENV SCRIPTARR_MACHINE_LABELS=$SCRIPTARR_MACHINE_LABELS

EXPOSE 3003

CMD ["npm", "start"]
