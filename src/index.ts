import * as tsConfigPaths from "tsconfig-paths";
tsConfigPaths.register(undefined as any);

import * as fs from "fs";
import * as os from "os";

import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";

import { config } from "./config";
import { BaseCluster, NodePV } from "./base-cluster";
import { Serving } from "./serving";
import { Exim } from "./mail";
import { Genshin } from "./genshin";
import { Ukulele } from "./ukulele";
import { Mc } from "./mc";
import { Prometheus } from "./mon";
import { IntelDevicePlugins } from "./base-cluster/intel-gpu";
import { Jellyfin } from "./jellyfin";
import { Shoko } from "./shoko";
import { CloudNativePg } from "./postgresql";
import { Immich } from "./immich";
import { EgressGateway } from "./egress";
import { Hath } from "./hath";
import { Service } from "./utils";
import { Haos } from "./haos";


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

    // intel gpu device plugin
    const intelGPU = new IntelDevicePlugins("intel-gpu", {
    }, {
        provider: namespaced('intel-gpu')
    });

    // mail transfer agent
    const mailer = new Exim("exim", {
        base: cluster,
        host: "unlimited-code.works",
    }, {
        provider: namespaced('mail-system')
    });

    // serving
    const serving = new Serving("kluster-serving", {
        base: cluster,
        smtp: mailer.smtpService,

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

    // Home Assistant, reached from inside the cluster
    const haos = new Haos("haos", {
        externalName: 'haos.zt.unlimited-code.works',
    }, { provider: namespaced('haos') });

    // monitoring
    const prometheus = new Prometheus("prometheus", {
        serving,
        domain: 'unlimited-code.works',
        subdomain: 'mon',
        authSubdomain: 'auth',

        smtp: mailer.smtpService,
        alertEmail: 'aetf@unlimited-code.works',
        haos: haos.service,
    }, {
        provider: namespaced("mon"),
    });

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

    // Database infrastructure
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

    // All media goes in one namespace because otherwise they can not share the
    // NodePV
    const mediaProvider = namespaced("media");
    const mediaPv = new NodePV('media-pv', {
        path: "/mnt/nas/Media",
        node: cluster.nodes.AetfArchHomelab,
        capacity: "10Ti",
        accessModes: ["ReadOnlyMany"]
    }, { provider: mediaProvider });

    // media serving using jellyfin
    const jellyfin = new Jellyfin("jellyfin", {
        serving,
        host: 'tube.unlimited-code.works',
        pvc: mediaPv.pvc,
    }, { provider: mediaProvider });

    const shoko = new Shoko("shoko", {
        base: cluster,
        pvc: mediaPv.pvc,
    }, { provider: mediaProvider });

    // Photo service using Immich, its library on a NAS-backed NodePV on the
    // homelab, following media-pv.
    const immichProvider = namespaced('immich');
    const immichPv = new NodePV('immich-pv', {
        path: "/mnt/nas/Immich",
        node: cluster.nodes.AetfArchHomelab,
        capacity: "5Ti",
        accessModes: ["ReadWriteOnce"],
    }, { provider: immichProvider });
    const immich = new Immich("immich", {
        serving,
        host: 'photos.unlimited-code.works',
        smtp: mailer.smtpService,
        authSubdomain: 'auth',
        domain: 'unlimited-code.works',
        libraryPvc: immichPv.pvc,
        dbStorageClass: cluster.localStableStorageClass.metadata.name,
        cacheStorageClass: cluster.localStorageClass.metadata.name,
        drillStorageClass: cluster.localStorageClass.metadata.name,
    }, { provider: immichProvider });

    // Hath@Home. Its public identity is the vps IP its LoadBalancer sits on,
    // so it egresses through the vps too -- which is what lets the pod be
    // scheduled on homelab, next to a disk big enough for its cache.
    const hathProvider = namespaced('hath');
    const hathEgress = new EgressGateway('hath-egress', {
        node: cluster.nodes.AetfArchVPS,
    }, { provider: hathProvider });
    // Its cache and data are on a NAS-backed NodePV, following media-pv.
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

