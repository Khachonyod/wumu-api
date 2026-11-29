import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SteamSyncService } from '../steam-sync/steam-sync.service.js';
import type { GetDeckQueryDto } from './dto/get-deck-query.dto.js';

export interface SteamNewsArticle {
    gid: string;
    appId: number;
    gameName: string;
    headerImage: string | null;
    discountPercent: number;
    title: string;
    url: string;
    author: string;
    feedLabel: string;
    date: number;
    summary: string;
    bannerImage: string | null;
}

interface RawSteamNewsResponse {
    appnews?: {
        appid: number;
        newsitems?: Array<{
            gid: string;
            title: string;
            url: string;
            author?: string;
            contents?: string;
            feedlabel?: string;
            date: number;
        }>;
    };
}

const STEAM_CLAN_IMAGE_URL = 'https://clan.fastly.steamstatic.com/images';

function extractClanImage(contents: string, fallback: string | null): string | null {
    const clanMatch = contents.match(/\{STEAM_CLAN_IMAGE\}\/([^\s"'\][\]]+\.(?:png|jpg|jpeg|webp|gif))/i);
    if (clanMatch?.[1]) {
        return `${STEAM_CLAN_IMAGE_URL}/${clanMatch[1]}`;
    }
    const httpMatch = contents.match(/https?:\/\/[^\s"'\][\]]+\.(?:png|jpg|jpeg|webp)/i);
    if (httpMatch?.[0]) {
        return httpMatch[0];
    }
    return fallback;
}

function cleanSteamNewsText(raw: string): string {
    return raw
        .replace(/\{STEAM_CLAN_IMAGE\}\/[^\s"'\][\]]+/gi, '')
        .replace(/\[img\][\s\S]*?\[\/img\]/gi, '')
        .replace(/\[previewyoutube=[^\]]*\][\s\S]*?\[\/previewyoutube\]/gi, '')
        .replace(/\[url=[^\]]*\]([\s\S]*?)\[\/url\]/gi, '$1')
        .replace(/\[\/?[a-z0-9=*_#-]+\]/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
}

@Injectable()
export class GamesService {
    private readonly logger = new Logger(GamesService.name);
    private cachedNews: { expiresAt: number; items: SteamNewsArticle[] } | null = null;

    constructor(
        private readonly prisma: PrismaService,
        private readonly steamSyncService: SteamSyncService,
    ) { }

    async getDeck(guestId: string, query: GetDeckQueryDto) {
        const where: Prisma.GameWhereInput = {
            isOnSale: true,
            swipes: {
                none: { userId: guestId },
            },
        };

        if (query.genres) {
            const genreList = query.genres.split(',').map((g) => g.trim()).filter(Boolean);
            if (genreList.length > 0) {
                where.genres = { hasSome: genreList };
            }
        }

        if (query.categories) {
            const categoryList = query.categories.split(',').map((c) => c.trim()).filter(Boolean);
            if (categoryList.length > 0) {
                where.categories = { hasSome: categoryList };
            }
        }

        if (query.developer) {
            where.developers = { has: query.developer.trim() };
        }

        if (query.publisher) {
            where.publishers = { has: query.publisher.trim() };
        }

        if (query.maxPrice !== undefined) {
            where.priceFinal = { lte: query.maxPrice * 100 }; // แปลงบาท -> สตางค์
        }

        if (query.minDiscount !== undefined) {
            where.discountPercent = { gte: query.minDiscount };
        }

        if (query.hasTrailer) {
            where.AND = [
                { trailerUrl: { not: null } },
                { trailerUrl: { not: '' } },
            ];
        }

        if (query.freeToKeep) {
            where.discountPercent = 100;
            where.priceFinal = 0;
            where.priceInitial = { gt: 0 }; // ต้องเคยมีราคาปกติมาก่อน (ไม่ใช่เกม F2P)
        }

        const limit = query.limit ?? 20;
        const games = await this.prisma.game.findMany({
            where,
            orderBy: { discountPercent: 'desc' },
            take: limit,
        });

        // ถ้าการ์ดที่เหลือในระบบเหลือน้อยกว่าจำนวนที่ขอ ให้ดึงชุดถัดไปจาก Steam รอไว้เบื้องหลัง
        if (games.length < limit) {
            this.steamSyncService.triggerBackgroundSyncMore(15);
        }

        return games;
    }

    async getFreeToKeepGames() {
        return this.prisma.game.findMany({
            where: {
                isOnSale: true,
                discountPercent: 100,
                priceFinal: 0,
                priceInitial: { gt: 0 },
            },
            orderBy: { priceInitial: 'desc' },
        });
    }

    async getSteamNews(): Promise<SteamNewsArticle[]> {
        const now = Date.now();
        if (this.cachedNews && this.cachedNews.expiresAt > now) {
            return this.cachedNews.items;
        }

        // เลือกเกมลดราคาเด่นใน DB มาดึงข่าวล่าสุดจาก Steam News API
        const topGames = await this.prisma.game.findMany({
            where: { isOnSale: true },
            orderBy: { discountPercent: 'desc' },
            take: 8,
            select: {
                steamAppId: true,
                name: true,
                headerImage: true,
                discountPercent: true,
            },
        });

        const fallbackApps: Array<{
            steamAppId: number;
            name: string;
            headerImage: string | null;
            discountPercent: number;
        }> = [
            {
                steamAppId: 730,
                name: 'Counter-Strike 2',
                headerImage: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/730/header.jpg',
                discountPercent: 0,
            },
            {
                steamAppId: 570,
                name: 'Dota 2',
                headerImage: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/570/header.jpg',
                discountPercent: 0,
            },
            {
                steamAppId: 2246340,
                name: 'Monster Hunter Wilds',
                headerImage: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/2246340/header.jpg',
                discountPercent: 0,
            },
            {
                steamAppId: 1091500,
                name: 'Cyberpunk 2077',
                headerImage: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1091500/header.jpg',
                discountPercent: 0,
            },
            {
                steamAppId: 1245620,
                name: 'ELDEN RING',
                headerImage: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1245620/header.jpg',
                discountPercent: 0,
            },
        ];

        const gamePool = topGames.length > 0 ? topGames : fallbackApps;

        const sources: Array<{
            steamAppId: number;
            name: string;
            headerImage: string | null;
            discountPercent: number;
            count: number;
        }> = [
            {
                steamAppId: 593110,
                name: 'Steam Official',
                headerImage: 'https://cdn.fastly.steamstatic.com/store/home/store_home_share.jpg',
                discountPercent: 0,
                count: 2,
            },
            ...gamePool.map((g) => ({ ...g, count: 1 })),
        ];

        const results = await Promise.all(
            sources.map(async (source) => {
                try {
                    const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${source.steamAppId}&count=${source.count}&maxlength=600&feeds=steam_community_announcements&format=json`;
                    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
                    if (!res.ok) return [];
                    const data = (await res.json()) as RawSteamNewsResponse;
                    const items = data.appnews?.newsitems ?? [];

                    return items.map((item): SteamNewsArticle => {
                        const rawContents = item.contents ?? '';
                        const summary = cleanSteamNewsText(rawContents);
                        const bannerImage = extractClanImage(rawContents, source.headerImage);
                        const officialSteamUrl = `https://store.steampowered.com/news/app/${source.steamAppId}/view/${item.gid}`;
                        return {
                            gid: item.gid,
                            appId: source.steamAppId,
                            gameName: source.name,
                            headerImage: source.headerImage,
                            discountPercent: source.discountPercent,
                            title: item.title,
                            url: officialSteamUrl,
                            author: item.author || 'Steam',
                            feedLabel: item.feedlabel || 'Community Announcements',
                            date: item.date,
                            summary: summary || item.title,
                            bannerImage,
                        };
                    });
                } catch (err) {
                    this.logger.warn(`Failed to fetch news for app ${source.steamAppId}: ${String(err)}`);
                    return [];
                }
            }),
        );

        const articles = results
            .flat()
            .sort((a, b) => b.date - a.date)
            .slice(0, 6);

        if (articles.length > 0) {
            this.cachedNews = {
                expiresAt: now + 15 * 60 * 1000,
                items: articles,
            };
        }

        return articles;
    }
}
