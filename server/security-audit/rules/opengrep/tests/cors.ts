import cors from 'cors';
import express from 'express';

const app = express();
// ruleid: js-cors-wildcard-credentials
app.use(cors({ origin: '*', credentials: true }));
// ruleid: js-cors-wildcard-credentials
app.use(cors({ credentials: true, origin: true }));
// ok: js-cors-wildcard-credentials
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));
// ok: js-cors-wildcard-credentials
app.use(cors({ origin: '*' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  // ruleid: js-cors-wildcard-credentials
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin as string);
  next();
});

app.use((req, res, next) => {
  // ok: js-cors-wildcard-credentials
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
