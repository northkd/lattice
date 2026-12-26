import * as dispatch from '../extensions/research-host/services/research-dispatch-service.mjs';
import { dispatchPeerContract } from './fixtures/dispatch-peer-contract.mjs';
dispatchPeerContract(dispatch, 'release dispatch');
