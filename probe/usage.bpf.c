#include <linux/bpf.h>
#include <stddef.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include "usage.h"

#define AF_INET 2
#define AF_INET6 10
#define SOCK_STREAM 1
#define SOCK_DGRAM 2
#define MSG_PEEK 2
#define MSG_ERRQUEUE 0x2000

/* CO-RE resolves these fields against the running kernel's BTF. */
#pragma clang attribute push (__attribute__((preserve_access_index)), apply_to = record)
struct in6_addr {
    union { __u32 u6_addr32[4]; } in6_u;
};
struct sock_common {
    __u16 skc_family;
    __be32 skc_daddr;
    __be32 skc_rcv_saddr;
    struct in6_addr skc_v6_daddr;
    struct in6_addr skc_v6_rcv_saddr;
};
struct sock { struct sock_common __sk_common; };
struct socket { struct sock *sk; short type; };
struct msghdr { void *msg_name; int msg_namelen; };
struct qstr { const unsigned char *name; };
struct dentry { struct qstr d_name; };
struct super_block { __u32 s_dev; };
struct inode { unsigned long i_ino; struct super_block *i_sb; };
struct path { struct dentry *dentry; };
struct file { struct path f_path; struct inode *f_inode; };
struct mm_struct { struct file *exe_file; };
struct task_struct { struct mm_struct *mm; };
#pragma clang attribute pop

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, struct app_key);
    __type(value, struct app_usage);
} app_bytes SEC(".maps");

struct peer_address {
    __u16 family;
    __u16 port;
    union {
        __be32 v4;
        struct { __u32 flow; __be32 v6[4]; };
    };
};

static __always_inline int ipv4_local(__be32 remote, __be32 local)
{
    return (bpf_ntohl(remote) >> 24) == 127 || (remote && remote == local);
}

static __always_inline int ipv6_local(const __be32 *remote, const __be32 *local)
{
    if (!remote[0] && !remote[1]) {
        if (!remote[2] && remote[3] == bpf_htonl(1))
            return 1;
        if (remote[2] == bpf_htonl(0xffff) && ipv4_local(remote[3], 0))
            return 1;
    }
    return (remote[0] || remote[1] || remote[2] || remote[3]) &&
           remote[0] == local[0] && remote[1] == local[1] &&
           remote[2] == local[2] && remote[3] == local[3];
}

static __always_inline int local_socket(struct sock *sk, struct msghdr *msg, int datagram)
{
    __u16 family = BPF_CORE_READ(sk, __sk_common.skc_family);
    if (family != AF_INET && family != AF_INET6)
        return 1;

    struct peer_address peer = {};
    if (datagram && msg) {
        const void *name = BPF_CORE_READ(msg, msg_name);
        int size = BPF_CORE_READ(msg, msg_namelen);
        if (name && size >= 16) {
            bpf_probe_read_kernel(&peer, 8, name);
            if (peer.family == AF_INET6 && size >= sizeof(peer))
                bpf_probe_read_kernel(&peer, sizeof(peer), name);
        }
    }

    if (family == AF_INET || peer.family == AF_INET) {
        __be32 local = BPF_CORE_READ(sk, __sk_common.skc_rcv_saddr);
        __be32 remote = peer.family == AF_INET ? peer.v4 :
                       BPF_CORE_READ(sk, __sk_common.skc_daddr);
        return ipv4_local(remote, local) || (!remote && ipv4_local(local, 0));
    }

    struct in6_addr local = {}, remote = {};
    BPF_CORE_READ_INTO(&local, sk, __sk_common.skc_v6_rcv_saddr);
    if (peer.family == AF_INET6)
        __builtin_memcpy(&remote, peer.v6, sizeof(remote));
    else
        BPF_CORE_READ_INTO(&remote, sk, __sk_common.skc_v6_daddr);
    __be32 *address = remote.in6_u.u6_addr32;
    __be32 *bound = local.in6_u.u6_addr32;
    return ipv6_local(address, bound) ||
           (!(address[0] || address[1] || address[2] || address[3]) &&
            ipv6_local(bound, address));
}

static __always_inline int count_bytes(struct socket *socket, struct msghdr *msg,
                                       long bytes, int outgoing)
{
    if (bytes <= 0)
        return 0;
    struct sock *sk = BPF_CORE_READ(socket, sk);
    short type = BPF_CORE_READ(socket, type);
    if (!sk || (type != SOCK_STREAM && type != SOCK_DGRAM) ||
        local_socket(sk, msg, type == SOCK_DGRAM))
        return 0;

    struct task_struct *task = (void *)bpf_get_current_task();
    struct file *exe = BPF_CORE_READ(task, mm, exe_file);
    if (!exe)
        return 0;

    struct app_key key = {};
    struct inode *inode = BPF_CORE_READ(exe, f_inode);
    key.inode = BPF_CORE_READ(inode, i_ino);
    key.device = BPF_CORE_READ(inode, i_sb, s_dev);
    if (!key.inode)
        return 0;

    struct app_usage *usage = bpf_map_lookup_elem(&app_bytes, &key);
    if (!usage) {
        struct app_usage initial = {};
        const unsigned char *name = BPF_CORE_READ(exe, f_path.dentry, d_name.name);
        if (bpf_probe_read_kernel_str(initial.name, sizeof(initial.name), name) <= 0)
            return 0;
        bpf_map_update_elem(&app_bytes, &key, &initial, BPF_NOEXIST);
        usage = bpf_map_lookup_elem(&app_bytes, &key);
        if (!usage)
            return 0;
    }

    if (outgoing)
        __sync_fetch_and_add(&usage->tx, bytes);
    else
        __sync_fetch_and_add(&usage->rx, bytes);
    return 0;
}

SEC("fexit/inet_sendmsg")
int BPF_PROG(send_ipv4, struct socket *socket, struct msghdr *msg, size_t size, int result)
{
    return count_bytes(socket, msg, result, 1);
}

SEC("fexit/inet6_sendmsg")
int BPF_PROG(send_ipv6, struct socket *socket, struct msghdr *msg, size_t size, int result)
{
    return count_bytes(socket, msg, result, 1);
}

SEC("fexit/inet_recvmsg")
int BPF_PROG(recv_ipv4, struct socket *socket, struct msghdr *msg, size_t size,
             int flags, int result)
{
    return count_bytes(socket, msg, flags & (MSG_PEEK | MSG_ERRQUEUE) ? 0 : result, 0);
}

SEC("fexit/inet6_recvmsg")
int BPF_PROG(recv_ipv6, struct socket *socket, struct msghdr *msg, size_t size,
             int flags, int result)
{
    return count_bytes(socket, msg, flags & (MSG_PEEK | MSG_ERRQUEUE) ? 0 : result, 0);
}

struct pipe_inode_info;

SEC("fexit/tcp_splice_read")
int BPF_PROG(recv_splice, struct socket *socket, void *offset,
             struct pipe_inode_info *pipe, size_t length, unsigned int flags, long result)
{
    return count_bytes(socket, 0, result, 0);
}

char LICENSE[] SEC("license") = "GPL";
