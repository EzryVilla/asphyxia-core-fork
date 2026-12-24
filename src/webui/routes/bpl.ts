import { Router } from 'express';
import { CONFIG } from '../../utils/ArgConfig';
import { getBplRelayStatus } from '../../bpl/BplRelayServer';
import { data } from '../shared/helpers';

export const bplRouter = Router();

bplRouter.get('/bpl', (req, res) => {
  res.render(
    'bpl',
    data(req, 'BPL Online', 'core', {
      matchingPort: Number(CONFIG.matching_port || 5700),
    })
  );
});

bplRouter.get('/api/bpl/rooms', (_req, res) => {
  res.json({
    rooms: getBplRelayStatus(false),
    serverTime: Date.now(),
  });
});
