import { IconMonitor } from '../../../components/primitives/icons.js';
import { lazyPane, registerPane } from '../panes/pane-registry.js';

registerPane({
  id: 'fleet-nodes', title: 'Nodes', icon: IconMonitor, needsSession: false,
  description: 'Health, capacity and parity for the Macs in the pool.',
  component: lazyPane(() => import('./MachinesCard.js').then(module => module.NodesPane)),
});
