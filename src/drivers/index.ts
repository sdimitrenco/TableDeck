import type { Engine } from '../types';
import type { Driver } from './driver';
import { mysqlDriver } from './mysql';
import { postgres } from './postgres';

export const drivers: Record<Engine, Driver> = { postgres, mysql: mysqlDriver };
