import { Router } from 'express';
import { CONFIG } from '../../utils/ArgConfig';
import { getBplRelayStatus, getBplHistory } from '../../bpl/BplRelayServer';
import { getDdrTitle, getDdrLevel, getDdrJacketUrl, getDdrRomaji } from './profile';
import { data } from '../shared/helpers';

export const bplRouter = Router();

const DDR_DIFF_NAMES = ['BEGINNER', 'BASIC', 'DIFFICULT', 'EXPERT', 'CHALLENGE'];

function songInfo(mcode: number, difficulty: number) {
  return {
    title: getDdrTitle(mcode),
    romaji: getDdrRomaji(mcode),
    difficultyName: DDR_DIFF_NAMES[difficulty] || `DIFF ${difficulty}`,
    level: getDdrLevel(mcode, difficulty, 0),
    jacketUrl: getDdrJacketUrl(mcode),
  };
}

bplRouter.get('/bpl', (req, res) => {
  res.render(
    'bpl',
    data(req, 'BPL Online', 'core', {
      matchingPort: Number(CONFIG.matching_port || 5700),
    })
  );
});

bplRouter.get('/api/bpl/rooms', (_req, res) => {
  const rooms = getBplRelayStatus(false).map(room => {
    if (!room.match?.song) return room;
    const { mcode, difficulty } = room.match.song;
    return {
      ...room,
      match: {
        ...room.match,
        songInfo: songInfo(mcode, difficulty),
      },
    };
  });
  const history = getBplHistory().map(battle => ({
    ...battle,
    songs: battle.songs.map(s => ({ ...s, songInfo: songInfo(s.mcode, s.difficulty) })),
  }));
  res.json({
    rooms,
    history,
    serverTime: Date.now(),
  });
});
