package dbpool

import (
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
)

// Snapshot is the part of a pool's pgxpool.Stat the collector exports.
type Snapshot struct {
	AcquireCount         int64
	AcquireDuration      time.Duration
	EmptyAcquireCount    int64
	EmptyAcquireWaitTime time.Duration
	CanceledAcquireCount int64
	NewConnsCount        int64
	AcquiredConns        int32
	IdleConns            int32
	ConstructingConns    int32
	MaxConns             int32
}

// SnapshotOf copies the exported fields out of a pgxpool.Stat.
func SnapshotOf(s *pgxpool.Stat) Snapshot {
	return Snapshot{
		AcquireCount:         s.AcquireCount(),
		AcquireDuration:      s.AcquireDuration(),
		EmptyAcquireCount:    s.EmptyAcquireCount(),
		EmptyAcquireWaitTime: s.EmptyAcquireWaitTime(),
		CanceledAcquireCount: s.CanceledAcquireCount(),
		NewConnsCount:        s.NewConnsCount(),
		AcquiredConns:        s.AcquiredConns(),
		IdleConns:            s.IdleConns(),
		ConstructingConns:    s.ConstructingConns(),
		MaxConns:             s.MaxConns(),
	}
}

var (
	descAcquires = prometheus.NewDesc("feed_go_db_pool_acquires_total",
		"Successful connection acquires from the pool (pgxpool AcquireCount).", []string{"pool"}, nil)
	descAcquireSeconds = prometheus.NewDesc("feed_go_db_pool_acquire_seconds_total",
		"Total time spent in successful connection acquires from the pool, waits included (pgxpool AcquireDuration).", []string{"pool"}, nil)
	descEmptyAcquires = prometheus.NewDesc("feed_go_db_pool_empty_acquires_total",
		"Successful acquires that found no idle connection and waited for one to be released or built, new connections included (pgxpool EmptyAcquireCount).", []string{"pool"}, nil)
	descEmptyAcquireWait = prometheus.NewDesc("feed_go_db_pool_empty_acquire_wait_seconds_total",
		"Total time empty acquires spent waiting for a connection to be released or built, connect time included (pgxpool EmptyAcquireWaitTime).", []string{"pool"}, nil)
	descCanceledAcquires = prometheus.NewDesc("feed_go_db_pool_canceled_acquires_total",
		"Acquires abandoned because their context ended first (pgxpool CanceledAcquireCount).", []string{"pool"}, nil)
	descNewConns = prometheus.NewDesc("feed_go_db_pool_new_conns_total",
		"Connections the pool opened (pgxpool NewConnsCount); each one is also an empty acquire.", []string{"pool"}, nil)
	descConns = prometheus.NewDesc("feed_go_db_pool_conns",
		"Connections in the pool by state (acquired, idle, constructing); their sum is the pool's total (pgxpool TotalConns).", []string{"pool", "state"}, nil)
	descMaxConns = prometheus.NewDesc("feed_go_db_pool_max_conns",
		"The pool's connection ceiling (pgxpool MaxConns).", []string{"pool"}, nil)
)

type namedStat struct {
	name string
	stat func() Snapshot
}

// StatsCollector exports each added pool's Stat at scrape time, labelled pool=<name>. A pgxpool
// "empty acquire" found no idle connection and waited for one to be released or built. Building one
// counts too, and with no minimum and an idle timeout the pool rebuilds routinely, so empty acquires
// beyond new_conns, or acquired conns at max_conns, are what show the ceiling holding requests back.
type StatsCollector struct {
	mu    sync.Mutex
	pools []namedStat
}

// NewStatsCollector returns a collector with no pools.
func NewStatsCollector() *StatsCollector { return &StatsCollector{} }

// Add exports p under pool=name.
func (c *StatsCollector) Add(name string, p *pgxpool.Pool) {
	c.add(name, func() Snapshot { return SnapshotOf(p.Stat()) })
}

func (c *StatsCollector) add(name string, stat func() Snapshot) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pools = append(c.pools, namedStat{name: name, stat: stat})
}

// Describe implements prometheus.Collector.
func (c *StatsCollector) Describe(ch chan<- *prometheus.Desc) {
	for _, d := range []*prometheus.Desc{descAcquires, descAcquireSeconds, descEmptyAcquires,
		descEmptyAcquireWait, descCanceledAcquires, descNewConns, descConns, descMaxConns} {
		ch <- d
	}
}

// Collect implements prometheus.Collector.
func (c *StatsCollector) Collect(ch chan<- prometheus.Metric) {
	c.mu.Lock()
	pools := append([]namedStat(nil), c.pools...)
	c.mu.Unlock()
	for _, p := range pools {
		s := p.stat()
		ch <- prometheus.MustNewConstMetric(descAcquires, prometheus.CounterValue, float64(s.AcquireCount), p.name)
		ch <- prometheus.MustNewConstMetric(descAcquireSeconds, prometheus.CounterValue, s.AcquireDuration.Seconds(), p.name)
		ch <- prometheus.MustNewConstMetric(descEmptyAcquires, prometheus.CounterValue, float64(s.EmptyAcquireCount), p.name)
		ch <- prometheus.MustNewConstMetric(descEmptyAcquireWait, prometheus.CounterValue, s.EmptyAcquireWaitTime.Seconds(), p.name)
		ch <- prometheus.MustNewConstMetric(descCanceledAcquires, prometheus.CounterValue, float64(s.CanceledAcquireCount), p.name)
		ch <- prometheus.MustNewConstMetric(descNewConns, prometheus.CounterValue, float64(s.NewConnsCount), p.name)
		ch <- prometheus.MustNewConstMetric(descConns, prometheus.GaugeValue, float64(s.AcquiredConns), p.name, "acquired")
		ch <- prometheus.MustNewConstMetric(descConns, prometheus.GaugeValue, float64(s.IdleConns), p.name, "idle")
		ch <- prometheus.MustNewConstMetric(descConns, prometheus.GaugeValue, float64(s.ConstructingConns), p.name, "constructing")
		ch <- prometheus.MustNewConstMetric(descMaxConns, prometheus.GaugeValue, float64(s.MaxConns), p.name)
	}
}
