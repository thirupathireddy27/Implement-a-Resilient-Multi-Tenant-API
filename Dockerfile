FROM node:20-alpine

WORKDIR /app

COPY package*.json ./

# Install npm packages in production mode
RUN npm install --only=production

COPY . .

ENV API_PORT=8080

EXPOSE ${API_PORT}

CMD ["node", "server.js"]
