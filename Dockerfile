FROM ghcr.io/puppeteer/puppeteer:22.15.0
WORKDIR /app
COPY package.json .
RUN npm install
COPY server.js .
CMD ["node", "server.js"]
