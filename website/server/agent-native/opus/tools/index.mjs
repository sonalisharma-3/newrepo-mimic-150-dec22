// Every tool module, in catalogue order.
import agent from './agent.mjs';
import patient from './patient.mjs';
import timeline from './timeline.mjs';
import labs from './labs.mjs';
import meds from './meds.mjs';
import imaging from './imaging.mjs';
import ecg from './ecg.mjs';
import pathology from './pathology.mjs';
import orders from './orders.mjs';
import payer from './payer.mjs';
import workflow from './workflow.mjs';
import write from './write.mjs';
export const TOOL_MODULES = [agent, patient, timeline, labs, meds, imaging, ecg, pathology, orders, payer, workflow, write];
