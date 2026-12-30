#define _GNU_SOURCE
#include <errno.h>
#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/prctl.h>
#include <bpf/bpf.h>
#include <bpf/btf.h>
#include <bpf/libbpf.h>
#include "usage.h"

static volatile sig_atomic_t stopped;

static void stop(int signum)
{
    (void)signum;
    stopped = 1;
}

static int snapshot(int map)
{
    struct app_key current, next;
    struct app_key *previous = NULL;
    puts("SAMPLE");
    while (!stopped && bpf_map_get_next_key(map, previous, &next) == 0) {
        struct app_usage usage;
        current = next;
        previous = &current;
        if (bpf_map_lookup_elem(map, &current, &usage) != 0)
            continue;
        printf("%" PRIu64 ":%" PRIu32 "\t%" PRIu64 "\t%" PRIu64 "\t",
               (uint64_t)current.inode, current.device,
               (uint64_t)usage.rx, (uint64_t)usage.tx);
        for (size_t i = 0; i < sizeof(usage.name) && usage.name[i]; ++i)
            printf("%02x", (unsigned char)usage.name[i]);
        putchar('\n');
    }
    if (!stopped && errno != ENOENT)
        return -1;
    puts("END");
    return fflush(stdout);
}

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "Usage: %s BPF_OBJECT SAMPLE_SECONDS\n", argv[0]);
        return 2;
    }
    char *end;
    long seconds = strtol(argv[2], &end, 10);
    if (*end || seconds < 1 || seconds > 60)
        return 2;

    signal(SIGINT, stop);
    signal(SIGTERM, stop);
    signal(SIGHUP, stop);
    /* The helper and its unpinned links die with the launching process. */
    pid_t parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGTERM) < 0 || parent != getppid())
        return 1;

    struct bpf_object *object = bpf_object__open_file(argv[1], NULL);
    if (!object) {
        perror("Open Netter eBPF object");
        return 1;
    }
    struct bpf_link *links[8] = {};
    size_t attached = 0;
    int status = 1;
    struct btf *btf = btf__load_vmlinux_btf();
    if (!btf) {
        fprintf(stderr, "Kernel BTF is required for application monitoring.\n");
        goto done;
    }
    struct bpf_program *program;
    bpf_object__for_each_program(program, object) {
        const char *target = bpf_program__section_name(program) + strlen("fexit/");
        if (btf__find_by_name_kind(btf, target, BTF_KIND_FUNC) < 0 &&
            (!strncmp(target, "inet6_", 6) || !strcmp(target, "tcp_splice_read")))
            bpf_program__set_autoload(program, false);
    }
    btf__free(btf);
    int load = bpf_object__load(object);
    if (load) {
        fprintf(stderr, "Could not load Netter eBPF programs: %s\n", strerror(-load));
        goto done;
    }
    bpf_object__for_each_program(program, object) {
        if (!bpf_program__autoload(program))
            continue;
        if (attached == sizeof(links) / sizeof(*links))
            goto done;
        struct bpf_link *link = bpf_program__attach(program);
        if (!link) {
            fprintf(stderr, "Could not attach %s: %s\n",
                    bpf_program__name(program), strerror(errno));
            goto done;
        }
        links[attached++] = link;
    }

    int map = bpf_object__find_map_fd_by_name(object, "app_bytes");
    if (map < 0)
        goto done;
    puts("READY");
    fflush(stdout);
    status = 0;
    while (!stopped) {
        if (snapshot(map) != 0) {
            status = 1;
            break;
        }
        struct timespec interval = { .tv_sec = seconds };
        while (!stopped && nanosleep(&interval, &interval) < 0 && errno == EINTR)
            continue;
    }

done:
    while (attached)
        bpf_link__destroy(links[--attached]);
    bpf_object__close(object);
    return status;
}
