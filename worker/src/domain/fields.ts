import { z } from 'zod';

export const id = z.number().int().nonnegative();
export const timestamp = z.iso.datetime();

export const MAX_NAME_LENGTH = 500;
export const MAX_TITLE_LENGTH = 2_000;
export const MAX_SEARCH_LENGTH = 1_000;
export const MAX_TEXT_LENGTH = 50_000;
export const MAX_LIST_VALUES = 50;
