import { CharacterPalette, Discipline } from '../types';

export const CHARACTER_PRESETS: Record<string, CharacterPalette> = {
  // Inspired by the near player in the showcase (ponytail, royal blue jersey, navy pleated skirt with white trim)
  aoi: {
    name: '高橋 葵 (A. TAKAHASHI)',
    shortName: 'TAKAHASHI',
    gender: 'F',
    skin: 0xf6d4be,
    hair: 0x1b2234,
    hairStyle: 'ponytail',
    jersey: 0x2255cc,
    jerseyTrim: 0xffffff,
    bottom: 0x17254a,
    bottomTrim: 0xf1f5f9,
    isSkirt: true,
    shoes: 0xf8fafc,
    racketFrame: 0xe2e8f0,
  },
  // Inspired by the far opponent in the showcase (bob hair + white headband, crisp white kit)
  yuki: {
    name: '佐藤 雪 (Y. SATO)',
    shortName: 'SATO',
    gender: 'F',
    skin: 0xf8dac5,
    hair: 0x241d29,
    hairStyle: 'bob',
    headband: 0xffffff,
    jersey: 0xf8fafc,
    jerseyTrim: 0xdbeafe,
    bottom: 0xf1f5f9,
    bottomTrim: 0x94a3b8,
    isSkirt: true,
    shoes: 0xf8fafc,
    racketFrame: 0x38bdf8,
  },
  haruka: {
    name: '宮崎 遙 (H. MIYAZAKI)',
    shortName: 'MIYAZAKI',
    gender: 'F',
    skin: 0xf7d6c0,
    hair: 0x3b241c,
    hairStyle: 'ponytail',
    headband: 0xef4444,
    jersey: 0x1e40af,
    jerseyTrim: 0x93c5fd,
    bottom: 0x17254a,
    bottomTrim: 0xe2e8f0,
    isSkirt: true,
    shoes: 0xf8fafc,
    racketFrame: 0xf59e0b,
  },
  chiharu: {
    name: '志田 千陽 (C. SHIDA)',
    shortName: 'SHIDA',
    gender: 'F',
    skin: 0xf9dcc8,
    hair: 0x452b22,
    hairStyle: 'bob',
    jersey: 0xdc2626,
    jerseyTrim: 0xfef2f2,
    bottom: 0x1e293b,
    bottomTrim: 0xf8fafc,
    isSkirt: true,
    shoes: 0xffffff,
    racketFrame: 0xf43f5e,
  },
  ren: {
    name: '渡邊 蓮 (R. WATANABE)',
    shortName: 'WATANABE',
    gender: 'M',
    skin: 0xf0c9ad,
    hair: 0x161b26,
    hairStyle: 'spiky',
    headband: 0x38bdf8,
    jersey: 0x1d4ed8,
    jerseyTrim: 0x60a5fa,
    bottom: 0x0f172a,
    bottomTrim: 0x38bdf8,
    isSkirt: false,
    shoes: 0xf8fafc,
    racketFrame: 0x38bdf8,
  },
  kaito: {
    name: '藤本 海斗 (K. FUJIMOTO)',
    shortName: 'FUJIMOTO',
    gender: 'M',
    skin: 0xefc6a9,
    hair: 0x261f1d,
    hairStyle: 'short',
    jersey: 0xe11d48,
    jerseyTrim: 0xffffff,
    bottom: 0x111827,
    bottomTrim: 0xf43f5e,
    isSkirt: false,
    shoes: 0xffffff,
    racketFrame: 0xfacc15,
  },
  sora: {
    name: '田中 蒼空 (S. TANAKA)',
    shortName: 'TANAKA',
    gender: 'M',
    skin: 0xf2ccb2,
    hair: 0x2c221e,
    hairStyle: 'spiky',
    jersey: 0x0f766e,
    jerseyTrim: 0x99f6e4,
    bottom: 0x0f172a,
    bottomTrim: 0x2dd4bf,
    isSkirt: false,
    shoes: 0xf8fafc,
    racketFrame: 0x10b981,
  },
  daiki: {
    name: '小林 大輝 (D. KOBAYASHI)',
    shortName: 'KOBAYASHI',
    gender: 'M',
    skin: 0xedc3a4,
    hair: 0x1a1e29,
    hairStyle: 'short',
    headband: 0xf8fafc,
    jersey: 0xf8fafc,
    jerseyTrim: 0xdc2626,
    bottom: 0x1e293b,
    bottomTrim: 0xef4444,
    isSkirt: false,
    shoes: 0xf1f5f9,
    racketFrame: 0xef4444,
  },
};

export interface DisciplineRoster {
  near: CharacterPalette[];
  far: CharacterPalette[];
  nearTeamLabel: string;
  farTeamLabel: string;
  speedScale: number;
  powerScale: number;
}

export function getRosterForDiscipline(discipline: Discipline): DisciplineRoster {
  switch (discipline) {
    case 'WS':
      return {
        near: [CHARACTER_PRESETS.aoi],
        far: [CHARACTER_PRESETS.yuki],
        nearTeamLabel: 'TAKAHASHI',
        farTeamLabel: 'SATO',
        speedScale: 1.0,
        powerScale: 0.96,
      };
    case 'MS':
      return {
        near: [CHARACTER_PRESETS.ren],
        far: [CHARACTER_PRESETS.kaito],
        nearTeamLabel: 'WATANABE',
        farTeamLabel: 'FUJIMOTO',
        speedScale: 1.08,
        powerScale: 1.12,
      };
    case 'WD':
      return {
        near: [CHARACTER_PRESETS.aoi, CHARACTER_PRESETS.haruka],
        far: [CHARACTER_PRESETS.yuki, CHARACTER_PRESETS.chiharu],
        nearTeamLabel: 'TAKAHASHI / MIYAZAKI',
        farTeamLabel: 'SATO / SHIDA',
        speedScale: 1.0,
        powerScale: 0.98,
      };
    case 'MD':
      return {
        near: [CHARACTER_PRESETS.ren, CHARACTER_PRESETS.sora],
        far: [CHARACTER_PRESETS.kaito, CHARACTER_PRESETS.daiki],
        nearTeamLabel: 'WATANABE / TANAKA',
        farTeamLabel: 'FUJIMOTO / KOBAYASHI',
        speedScale: 1.09,
        powerScale: 1.15,
      };
    case 'XD':
      return {
        near: [CHARACTER_PRESETS.aoi, CHARACTER_PRESETS.ren],
        far: [CHARACTER_PRESETS.chiharu, CHARACTER_PRESETS.daiki],
        nearTeamLabel: 'TAKAHASHI / WATANABE',
        farTeamLabel: 'SHIDA / KOBAYASHI',
        speedScale: 1.05,
        powerScale: 1.08,
      };
  }
}
