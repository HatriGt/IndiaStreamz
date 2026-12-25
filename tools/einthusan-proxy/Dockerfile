FROM node:22-alpine
WORKDIR /app
COPY server.js .
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://localhost:8080/healthz || exit 1
USER node
CMD ["node", "server.js"]
