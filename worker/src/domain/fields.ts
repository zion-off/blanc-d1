import { z } from 'zod';

export const id = z.number().int().nonnegative();
export const timestamp = z.iso.datetime();

export const MAX_NAME_LENGTH = 500;
export const MAX_LIST_VALUES = 50;
