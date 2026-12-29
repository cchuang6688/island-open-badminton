import { Discipline, MatchConfig, PointEndInfo, ServiceBox, TeamSide } from '../types';
import { isPointInCourt, isServeInBox } from '../engine/CourtConstants';

export interface ScoreSnapshot {
  nearPoints: number;
  farPoints: number;
  nearSets: number;
  farSets: number;
  servingTeam: TeamSide;
  serviceBox: ServiceBox;
  /** In doubles, tracks which player (0 or 1) of each team is currently on the right court */
  nearRightSlotIndex: 0 | 1;
  farRightSlotIndex: 0 | 1;
  currentSet: number;
  rallyCount: number;
  longestRally: number;
  isDeuce: boolean;
  gamePointTeam: TeamSide | null;
  matchPointTeam: TeamSide | null;
}

export class RulesEngine {
  public nearPoints = 0;
  public farPoints = 0;
  public nearSets = 0;
  public farSets = 0;
  public servingTeam: TeamSide = 'near';
  public nearRightSlotIndex: 0 | 1 = 0;
  public farRightSlotIndex: 0 | 1 = 0;
  public currentSet = 1;
  public rallyCount = 0;
  public longestRally = 0;
  public isServeShotInFlight = false;

  private config: MatchConfig;

  constructor(config: MatchConfig) {
    this.config = config;
  }

  public isDoubles(discipline: Discipline = this.config.discipline): boolean {
    return discipline === 'WD' || discipline === 'MD' || discipline === 'XD';
  }

  public resetMatch(config: MatchConfig): void {
    this.config = config;
    this.nearPoints = 0;
    this.farPoints = 0;
    this.nearSets = 0;
    this.farSets = 0;
    this.servingTeam = 'near';
    this.nearRightSlotIndex = 0;
    this.farRightSlotIndex = 0;
    this.currentSet = 1;
    this.rallyCount = 0;
    this.longestRally = 0;
    this.isServeShotInFlight = false;
  }

  public startNextSet(): void {
    this.nearPoints = 0;
    this.farPoints = 0;
    this.currentSet += 1;
    this.nearRightSlotIndex = 0;
    this.farRightSlotIndex = 0;
    this.rallyCount = 0;
    this.isServeShotInFlight = false;
  }

  public getServiceBox(): ServiceBox {
    const score = this.servingTeam === 'near' ? this.nearPoints : this.farPoints;
    return score % 2 === 0 ? 'right' : 'left';
  }

  /** Which player slot (0 or 1) is currently serving for the serving team */
  public getServerSlotIndex(): 0 | 1 {
    if (!this.isDoubles()) return 0;
    const box = this.getServiceBox();
    const rightIdx = this.servingTeam === 'near' ? this.nearRightSlotIndex : this.farRightSlotIndex;
    return box === 'right' ? rightIdx : (rightIdx === 0 ? 1 : 0);
  }

  /** Evaluate floor landing and award point according to BWF rules */
  public evaluateLanding(
    landX: number,
    landZ: number,
    lastHitterTeam: TeamSide,
    wasNetFault: boolean,
    wasNetCord: boolean
  ): PointEndInfo {
    const doubles = this.isDoubles();
    const opponent: TeamSide = lastHitterTeam === 'near' ? 'far' : 'near';
    let winner: TeamSide;
    let reason: PointEndInfo['reason'];

    if (wasNetFault) {
      winner = opponent;
      reason = 'net';
    } else if (this.isServeShotInFlight) {
      const box = this.getServiceBox();
      const legalServe = isServeInBox(landX, landZ, opponent, box, doubles);
      if (legalServe) {
        winner = lastHitterTeam;
        reason = 'in';
      } else {
        winner = opponent;
        reason = 'service_fault';
      }
    } else {
      // Did it land on hitter's own side? (fault)
      const landedOnOwnSide =
        (lastHitterTeam === 'near' && landZ >= 0) || (lastHitterTeam === 'far' && landZ <= 0);
      if (landedOnOwnSide) {
        winner = opponent;
        reason = 'net';
      } else {
        const isIn = isPointInCourt(landX, landZ, opponent, doubles);
        winner = isIn ? lastHitterTeam : opponent;
        reason = isIn ? 'in' : 'out';
      }
    }

    const prevServer = this.servingTeam;
    if (winner === 'near') {
      this.nearPoints += 1;
      if (doubles && prevServer === 'near') {
        // BWF doubles: serving team swaps left/right courts only when winning on own serve
        this.nearRightSlotIndex = this.nearRightSlotIndex === 0 ? 1 : 0;
      }
    } else {
      this.farPoints += 1;
      if (doubles && prevServer === 'far') {
        this.farRightSlotIndex = this.farRightSlotIndex === 0 ? 1 : 0;
      }
    }

    this.servingTeam = winner;
    this.isServeShotInFlight = false;
    if (this.rallyCount > this.longestRally) {
      this.longestRally = this.rallyCount;
    }

    const setWonBy = this.checkSetWinner();
    let matchWonBy: TeamSide | null = null;
    if (setWonBy === 'near') {
      this.nearSets += 1;
      if (this.nearSets >= this.config.setsToWin) matchWonBy = 'near';
    } else if (setWonBy === 'far') {
      this.farSets += 1;
      if (this.farSets >= this.config.setsToWin) matchWonBy = 'far';
    }

    const snap = this.getSnapshot();
    const rallyLen = this.rallyCount;
    this.rallyCount = 0;

    return {
      winner,
      reason,
      landX,
      landZ,
      rallyLength: rallyLen,
      wasNetCord,
      isGamePoint: snap.gamePointTeam !== null,
      isMatchPoint: snap.matchPointTeam !== null,
      setWonBy,
      matchWonBy,
    };
  }

  private checkSetWinner(): TeamSide | null {
    const target = this.config.pointsToWin;
    const cap = target === 21 ? 30 : target + 5;
    if (this.nearPoints >= target && (this.nearPoints - this.farPoints >= 2 || this.nearPoints >= cap)) {
      return 'near';
    }
    if (this.farPoints >= target && (this.farPoints - this.nearPoints >= 2 || this.farPoints >= cap)) {
      return 'far';
    }
    return null;
  }

  public getSnapshot(): ScoreSnapshot {
    const target = this.config.pointsToWin;
    const cap = target === 21 ? 30 : target + 5;
    const isDeuce = this.nearPoints >= target - 1 && this.farPoints >= target - 1 && this.nearPoints === this.farPoints;

    let gamePointTeam: TeamSide | null = null;
    if (
      this.nearPoints >= target - 1 &&
      (this.nearPoints > this.farPoints || this.nearPoints === cap - 1)
    ) {
      gamePointTeam = 'near';
    } else if (
      this.farPoints >= target - 1 &&
      (this.farPoints > this.nearPoints || this.farPoints === cap - 1)
    ) {
      gamePointTeam = 'far';
    }

    let matchPointTeam: TeamSide | null = null;
    if (gamePointTeam === 'near' && this.nearSets === this.config.setsToWin - 1) {
      matchPointTeam = 'near';
    } else if (gamePointTeam === 'far' && this.farSets === this.config.setsToWin - 1) {
      matchPointTeam = 'far';
    }

    return {
      nearPoints: this.nearPoints,
      farPoints: this.farPoints,
      nearSets: this.nearSets,
      farSets: this.farSets,
      servingTeam: this.servingTeam,
      serviceBox: this.getServiceBox(),
      nearRightSlotIndex: this.nearRightSlotIndex,
      farRightSlotIndex: this.farRightSlotIndex,
      currentSet: this.currentSet,
      rallyCount: this.rallyCount,
      longestRally: this.longestRally,
      isDeuce,
      gamePointTeam,
      matchPointTeam,
    };
  }
}
