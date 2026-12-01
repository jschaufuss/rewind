FROM node:22-alpine AS build

RUN apk add --no-cache git python3 make g++
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime

RUN apk add --no-cache ffmpeg python3 make g++
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && apk del python3 make g++
COPY --from=build /app/dist ./dist

EXPOSE 4000
CMD ["node", "dist/server/server.js"]
