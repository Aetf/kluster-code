import * as tsConfigPaths from "tsconfig-paths";
tsConfigPaths.register(undefined as any);

import * as fs from "fs";
import * as os from "os";

import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";

import { config } from "./config";
import { BaseCluster, NodePV } from "./base-cluster";
import { Serving } from "./serving";
import { Genshin } from "./genshin";
import { Ukulele } from "./ukulele";
import { Mc } from "./mc";
import { CloudNativePg } from "./postgresql";
import { EgressGateway } from "./egress";
import { Hath } from "./hath";


// All k8s providers connect using the ambient kubeconfig. We pass its *content*
// (not the resolved path) so provider state is identical no matter where Pulumi
// runs: locally the path is ~/.config/kube/config, in CI it is
// /home/runner/.kube/config, and storing the path churns the state on every run.
// Wrapped in pulumi.secret() so the admin credentials stay encrypted in state.
const kubeconfig = pulumi.secret(
    fs.readFileSync(process.env["KUBECONFIG"] ?? `${os.homedir()}/.kube/config`, "utf8"),
);

function namespaced(ns: string, createNs?: boolean, args?: k8s.ProviderArgs): k8s.Provider {
    if (createNs ?? true) {
        const namespace = new k8s.core.v1.Namespace(ns, {
            metadata: {
                name: ns,
            }
        }, { deleteBeforeReplace: true });
    }
    return new k8s.Provider(`${ns}-provider`, {
        ...args,
        kubeconfig,
        suppressDeprecationWarnings: true,
        namespace: ns,
    });
}

function setup() {
    // base cluster
    const cluster = new BaseCluster("kluster", { isSetupSecrets: config.setupSecrets }, {
        provider: new k8s.Provider('k8s-provider', {
            kubeconfig,
            suppressDeprecationWarnings: true,
            namespace: 'kube-system'
        }),
    });

    if (config.setupSecrets) {
        return;
    }

    // serving
    const serving = new Serving("kluster-serving", {
        base: cluster,

        externalIPs: new pulumi.Config().requireObject<string[]>('servingExternalIPs'),
        httpPort: config.staging ? 10000 : 80,
        httpsPort: config.staging ? 10443 : 443,

        domain: 'unlimited-code.works',
        certificates: [{
            main: 'unlimited-code.works',
            sans: [
                "*.unlimited-code.works",
                "*.hosts.unlimited-code.works",
                "*.stats.unlimited-code.works",
            ],
        }, {
            main: 'unlimitedcodeworks.xyz',
            sans: [
                "*.unlimitedcodeworks.xyz",
            ],
        }, {
            main: 'jiahui.id',
        }, {
            main: 'jiahui.love',
            sans: [
                "*.jiahui.love",
            ],
        }],
    }, { provider: namespaced('serving-system') });

    // The claim of the Prometheus that watched this cluster is in this
    // namespace, cold, until the 90 days that Prometheus kept its samples have
    // passed since it stopped, on 2026-12-25. This program does not declare the
    // claim: a StatefulSet's claim template made it. Its volume is `Retain`,
    // set by hand, since its class makes volumes `Delete`. The claim would go
    // with the namespace, which is protected so that the claim stays bound.
    new k8s.core.v1.Namespace("mon", {
        metadata: {
            name: "mon",
        }
    }, { deleteBeforeReplace: true, protect: true });

    // admin user
    const admin = new k8s.core.v1.ServiceAccount("admin-user", {});
    new k8s.rbac.v1.ClusterRoleBinding("admin-user", {
        roleRef: {
            apiGroup: "rbac.authorization.k8s.io",
            kind: "ClusterRole",
            name: "cluster-admin",
        },
        subjects: [{
            kind: admin.kind,
            name: admin.metadata.name,
            namespace: admin.metadata.namespace,
        }],
    });

    // The operator of CloudNativePG, which has no database here. It has to
    // outlive the Barman plugin's Service by a deploy: it puts a finalizer on
    // that Service and is alone in clearing it, and nothing orders the two
    // deletes within one deploy.
    const cnpg = new CloudNativePg("cnpg", {}, {
        provider: namespaced("cnpg-system"),
    });

    // genshin everyday task
    const genshin = new Genshin("genshin", {
    }, {
        provider: namespaced("genshin")
    });

    // ukulele, a discord music bot
    // install into default namespace
    if (config.enableUkulele) {
        const ukulele = new Ukulele("ukulele", {
            base: cluster,
        });
    }

    // Minecraft server
    if (config.enableMc) {
        const mc = new Mc("mc", {
            base: cluster,
            serving,
            mapHost: "mcmap.unlimited-code.works"
        }, {
            provider: namespaced("mc"),
        });
    }

    // Hath@Home. Its public identity is the vps IP its LoadBalancer sits on,
    // so it egresses through the vps too -- which is what lets the pod be
    // scheduled on homelab, next to a disk big enough for its cache.
    const hathProvider = namespaced('hath');
    const hathEgress = new EgressGateway('hath-egress', {
        node: cluster.nodes.AetfArchVPS,
    }, { provider: hathProvider });
    // Its cache and data are on a NAS-backed NodePV.
    const hathPv = new NodePV('hath-pv', {
        path: "/mnt/nas/Hath",
        node: cluster.nodes.AetfArchHomelab,
        capacity: "60Gi",
        accessModes: ["ReadWriteOnce"],
    }, { provider: hathProvider });
    const hath = new Hath('hath', {
        base: cluster,
        dataPvc: hathPv.pvc,
        egress: hathEgress,
    }, { provider: hathProvider });
}

setup();

