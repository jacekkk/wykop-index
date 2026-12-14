import { useState, useEffect } from "react";
import "./App.css";
import { tablesDB, storage } from "./lib/appwrite";
import { Query } from "appwrite";
import { SentimentCandleChart } from './SentimentCandleChart';
import { SentimentLineChartWithLegend } from './SentimentLineChart';
import { EntriesChart } from './EntriesChart';
import { FollowersChart } from './FollowersChart';
import { ActiveUsersChart } from './ActiveUsersChart';
import { EarningsPage } from './EarningsPage';

// Constants
const DATABASE_ID = '69617178003ac8ef4fba';
const SENTIMENT_COLLECTION_ID = 'sentiment';
const REPLIES_COLLECTION_ID = 'replies';
const BUCKET_ID = '6961715000182498a35a';

// Helper functions
const getSentimentColor = (sentiment) => {
  if (sentiment <= 20) return '#b91c1c';
  if (sentiment <= 40) return '#ef4444';
  if (sentiment <= 60) return '#FFBF00';
  if (sentiment <= 80) return '#4CBB17';
  return '#008000';
};

const formatUTCDate = (date) => {
  return new Date(date).toLocaleDateString('pl-PL', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'UTC'
  });
};

const RECAP_PAGE = 'podsumowanie-roku';
const PAGES = [
  { id: 'home', label: 'Strona główna' },
  { id: 'charts', label: 'Wykresy' },
  { id: 'answers', label: 'Odpowiedzi' },
  { id: 'earnings', label: 'Wyniki kwartalne' },
  { id: RECAP_PAGE, label: 'Podsumowanie roku' },
];
const getPageFromHash = () => {
  const hash = window.location.hash.replace('#', '');
  return PAGES.some(page => page.id === hash) ? hash : 'home';
};

function App() {
  const [sentimentData, setSentimentData] = useState([]);
  const [loadingSentiment, setLoadingSentiment] = useState(true);
  const [error, setError] = useState(null);
  const [imageUrl, setImageUrl] = useState(null);
  const [chartData, setChartData] = useState({ sentiment: [], entries: [], followers: [], activeUsers: [] });
  const [rawSentimentData, setRawSentimentData] = useState([]);
  const [comparisons, setComparisons] = useState({
    yesterdaySentiment: null,
    yesterdayEntries: null,
    yesterdayUsers: null,
    weekAgoFollowers: null
  });
  const [replies, setReplies] = useState([]);
  const [loadingReplies, setLoadingReplies] = useState(true);
  const [currentPage, setCurrentPage] = useState(getPageFromHash);

  useEffect(() => {
    const onHashChange = () => setCurrentPage(getPageFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Fetch sentiment data and latest image from Appwrite
  useEffect(() => {
    async function fetchData() {
      setLoadingSentiment(true);
      try {
        // Fetch the latest sentiment entry
        const response = await tablesDB.listRows({
          databaseId: DATABASE_ID,
          tableId: SENTIMENT_COLLECTION_ID,
          queries: [
            Query.orderDesc('$createdAt'),
            Query.limit(1)
          ]
        });
        
        // Parse JSON strings into objects
        const parsedDocuments = response.rows.map(doc => ({
          ...doc,
          topQuotes: doc.topQuotes?.startsWith('[') ? JSON.parse(doc.topQuotes) : [],
          mostDiscussed: doc.mostDiscussed?.startsWith('[') ? JSON.parse(doc.mostDiscussed) : [],
          mostEntriesLast24h: doc.mostEntriesLast24h?.startsWith('{') ? JSON.parse(doc.mostEntriesLast24h) : null,
          mostCommentsLast24h: doc.mostCommentsLast24h?.startsWith('{') ? JSON.parse(doc.mostCommentsLast24h) : null,
          mostCombinedLast24h: doc.mostCombinedLast24h?.startsWith('{') ? JSON.parse(doc.mostCombinedLast24h) : null
        }));
        
        setSentimentData(parsedDocuments);

        // Fetch historical data for last 180 days
        try {
          const now = new Date();
          // Get start of day 180 days ago to include all records from that day
          const oneHundredEightyDaysAgo = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
          oneHundredEightyDaysAgo.setUTCHours(0, 0, 0, 0);
          const historicalResponse = await tablesDB.listRows({
            databaseId: DATABASE_ID,
            tableId: SENTIMENT_COLLECTION_ID,
            queries: [
              Query.greaterThanEqual('$createdAt', oneHundredEightyDaysAgo.toISOString()),
              Query.orderAsc('$createdAt'),
              Query.limit(500)
            ]
          });
          
          const chartData = historicalResponse.rows.map(doc => ({
            date: formatUTCDate(doc.$createdAt),
            sentiment: doc.sentiment,
            timestamp: doc.$createdAt,
            createdAt: new Date(doc.$createdAt)
          }));
          
          // Store raw data for candlestick chart
          setRawSentimentData(chartData);
          
          // Group by date and calculate averages
          const groupedByDate = chartData.reduce((acc, item) => {
            if (!acc[item.date]) {
              acc[item.date] = {
                date: item.date,
                sentiments: [],
                timestamp: item.timestamp
              };
            }
            acc[item.date].sentiments.push(item.sentiment);
            return acc;
          }, {});
          
          const averagedData = Object.values(groupedByDate).map(group => ({
            date: group.date,
            sentiment: Math.round(group.sentiments.reduce((sum, val) => sum + val, 0) / group.sentiments.length),
            timestamp: group.timestamp
          }));

          // Extract yesterday's and week ago sentiment from averaged data
          const reportDate = new Date(response.rows[0]?.$createdAt ?? now);
          const yesterdayUTC = new Date(reportDate.getTime() - 24 * 60 * 60 * 1000);
          const yesterdayFormatted = formatUTCDate(yesterdayUTC);
          const yesterdayData = averagedData.find(item => item.date === yesterdayFormatted);

          // Extract yesterday's entries and week ago followers using UTC boundaries
          const startOfTodayUTC = new Date(Date.UTC(reportDate.getUTCFullYear(), reportDate.getUTCMonth(), reportDate.getUTCDate()));
          const startOfYesterdayUTC = new Date(startOfTodayUTC.getTime() - 24 * 60 * 60 * 1000);
          const startOfWeekAgoUTC = new Date(startOfTodayUTC.getTime() - 7 * 24 * 60 * 60 * 1000);
          const endOfWeekAgoUTC = new Date(startOfWeekAgoUTC.getTime() + 24 * 60 * 60 * 1000);
          
          const yesterdayEntries = historicalResponse.rows.filter(doc => {
            if (response.rows.length > 0 && doc.$id === response.rows[0].$id) return false;
            const docDate = new Date(doc.$createdAt);
            return docDate >= startOfYesterdayUTC && docDate < startOfTodayUTC;
          });
          
          const weekAgoEntries = historicalResponse.rows.filter(doc => {
            if (response.rows.length > 0 && doc.$id === response.rows[0].$id) return false;
            const docDate = new Date(doc.$createdAt);
            return docDate >= startOfWeekAgoUTC && docDate < endOfWeekAgoUTC;
          });

          // Process entries data for chart
          const entriesChartData = historicalResponse.rows
            .filter(doc => doc.entriesLast24h !== null && doc.entriesLast24h !== undefined)
            .map(doc => ({
              date: formatUTCDate(doc.$createdAt),
              entries: doc.entriesLast24h,
              timestamp: doc.$createdAt
            }));
          
          // Group by date and take the latest entry for each date
          const entriesGroupedByDate = entriesChartData.reduce((acc, item) => {
            if (!acc[item.date] || new Date(item.timestamp) > new Date(acc[item.date].timestamp)) {
              acc[item.date] = item;
            }
            return acc;
          }, {});
          
          const entriesData = Object.values(entriesGroupedByDate).sort((a, b) => 
            new Date(a.timestamp) - new Date(b.timestamp)
          );

          // Process followers data for chart
          const followersChartData = historicalResponse.rows
            .filter(doc => doc.followers !== null && doc.followers !== undefined)
            .map(doc => ({
              date: formatUTCDate(doc.$createdAt),
              followers: doc.followers,
              timestamp: doc.$createdAt
            }));
          
          // Group by date and take the latest entry for each date
          const followersGroupedByDate = followersChartData.reduce((acc, item) => {
            if (!acc[item.date] || new Date(item.timestamp) > new Date(acc[item.date].timestamp)) {
              acc[item.date] = item;
            }
            return acc;
          }, {});
          
          const followersData = Object.values(followersGroupedByDate).sort((a, b) => 
            new Date(a.timestamp) - new Date(b.timestamp)
          );

          // Process active users data for chart
          const activeUsersChartData = historicalResponse.rows
            .filter(doc => doc.uniqueUsersLast24h !== null && doc.uniqueUsersLast24h !== undefined)
            .map(doc => ({
              date: formatUTCDate(doc.$createdAt),
              activeUsers: doc.uniqueUsersLast24h,
              timestamp: doc.$createdAt
            }));

          // Group by date and take the latest entry for each date
          const activeUsersGroupedByDate = activeUsersChartData.reduce((acc, item) => {
            if (!acc[item.date] || new Date(item.timestamp) > new Date(acc[item.date].timestamp)) {
              acc[item.date] = item;
            }
            return acc;
          }, {});

          const activeUsersData = Object.values(activeUsersGroupedByDate).sort((a, b) =>
            new Date(a.timestamp) - new Date(b.timestamp)
          );
          
          // Set all state in one operation
          setChartData({ sentiment: averagedData, entries: entriesData, followers: followersData, activeUsers: activeUsersData });
          setComparisons({
            yesterdaySentiment: yesterdayData?.sentiment ?? null,
            yesterdayEntries: yesterdayEntries.length > 0 ? yesterdayEntries[yesterdayEntries.length - 1].entriesLast24h : null,
            yesterdayUsers: yesterdayEntries.length > 0 ? yesterdayEntries[yesterdayEntries.length - 1].uniqueUsersLast24h : null,
            weekAgoFollowers: weekAgoEntries.length > 0 ? weekAgoEntries[weekAgoEntries.length - 1].followers : null
          });
        } catch (err) {
          console.error('Error fetching historical data:', err);
          setError('Nie udało się pobrać danych historycznych');
        }

        // Fetch the composite image from the latest sentiment data
        if (response.rows.length > 0) {
          const fileId = response.rows[0].imageId || 'wykopindex_v2';
          const imageViewUrl = storage.getFileView(BUCKET_ID, fileId);
          setImageUrl(imageViewUrl);
        }

        setLoadingSentiment(false);
      } catch (err) {
        console.error('Error fetching data:', err);
        setError('Nie udało się pobrać danych o sentymencie');
        setLoadingSentiment(false);
      }
    }
    
    async function fetchReplies() {
      setLoadingReplies(true);
      try {
        const response = await tablesDB.listRows({
          databaseId: DATABASE_ID,
          tableId: REPLIES_COLLECTION_ID,
          queries: [
            Query.orderDesc('$createdAt'),
            Query.limit(5)
          ]
        });
        setReplies(response.rows);
      } catch (err) {
        console.error('Error fetching replies:', err);
      } finally {
        setLoadingReplies(false);
      }
    }
    
    fetchData();
    fetchReplies();
  }, []);

  return (
    <main className="flex flex-col items-center px-3 sm:px-4 min-h-screen bg-white">
      {/* Navigation */}
      <div className={currentPage === RECAP_PAGE ? 'flex h-dvh min-h-[340px] w-full max-w-4xl flex-col py-2 md:py-5' : 'w-full max-w-4xl pt-2 md:pt-5'}>
        <nav aria-label="Główna" className="w-full max-w-4xl shrink-0 mb-2 border-b border-[#EDEDF0]">
          <div className="flex flex-wrap justify-center md:justify-start">
            {PAGES.map(({ id, label }) => (
              <a
                key={id}
                href={`#${id}`}
                aria-current={currentPage === id ? 'page' : undefined}
                className={`whitespace-nowrap px-2 py-2 text-[13px] sm:px-4 sm:py-3 sm:text-sm font-medium transition-colors border-b-2 -mb-px ${
                  currentPage === id
                    ? 'border-[#FD366E] text-[#FD366E]'
                    : 'border-transparent text-[#97979B] hover:text-[#2D2D31]'
                }`}
              >
                {label}
              </a>
            ))}
          </div>
        </nav>
        {currentPage === RECAP_PAGE && (
          <iframe
            title="Podsumowanie roku 2026 – #gielda"
            src="/podsumowanie-2026.html"
            className="min-h-0 w-full flex-1 rounded-xl border-0 bg-[#111014]"
          />
        )}
      </div>

      {/* Error Display */}
      {error && currentPage !== RECAP_PAGE && (
        <div className="w-full max-w-4xl mb-4 p-4 bg-red-50 border border-red-200 rounded-md">
          <p className="text-red-800 text-sm">{error}</p>
        </div>
      )}

      {/* Home Page */}
      {currentPage === 'home' && (
      <section className="mt-2 w-full max-w-4xl">
        {loadingSentiment ? (
          <div className="flex justify-center items-center p-8">
            <div role="status">
              <svg
                aria-hidden="true"
                className="h-8 w-8 animate-spin fill-[#FD366E] text-gray-200"
                viewBox="0 0 100 101"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                <path
                  d="M100 50.5908C100 78.2051 77.6142 100.591 50 100.591C22.3858 100.591 0 78.2051 0 50.5908C0 22.9766 22.3858 0.59082 50 0.59082C77.6142 0.59082 100 22.9766 100 50.5908ZM9.08144 50.5908C9.08144 73.1895 27.4013 91.5094 50 91.5094C72.5987 91.5094 90.9186 73.1895 90.9186 50.5908C90.9186 27.9921 72.5987 9.67226 50 9.67226C27.4013 9.67226 9.08144 27.9921 9.08144 50.5908Z"
                  fill="currentColor"
                />
                <path
                  d="M93.9676 39.0409C96.393 38.4038 97.8624 35.9116 97.0079 33.5539C95.2932 28.8227 92.871 24.3692 89.8167 20.348C85.8452 15.1192 80.8826 10.7238 75.2124 7.41289C69.5422 4.10194 63.2754 1.94025 56.7698 1.05124C51.7666 0.367541 46.6976 0.446843 41.7345 1.27873C39.2613 1.69328 37.813 4.19778 38.4501 6.62326C39.0873 9.04874 41.5694 10.4717 44.0505 10.1071C47.8511 9.54855 51.7191 9.52689 55.5402 10.0491C60.8642 10.7766 65.9928 12.5457 70.6331 15.2552C75.2735 17.9648 79.3347 21.5619 82.5849 25.841C84.9175 28.9121 86.7997 32.2913 88.1811 35.8758C89.083 38.2158 91.5421 39.6781 93.9676 39.0409Z"
                  fill="currentFill"
                />
              </svg>
              <span className="sr-only">Ładowanie danych o sentymencie...</span>
            </div>
          </div>
        ) : sentimentData.length === 0 ? (
          <div className="text-center p-8 border border-[#EDEDF0] rounded-md bg-white">
            <p className="text-[#97979B]">Brak dostępnych danych o sentymencie</p>
          </div>
        ) : (
          <div className="space-y-4">
            {sentimentData.map((item) => (
              <div key={item.$id} className="rounded-md bg-white overflow-hidden">
                {imageUrl && (
                  <div className="pt-6">
                    <img 
                      src={imageUrl} 
                      alt="Wykop sentiment visualization" 
                      className="w-full"
                    />
                  </div>
                )}
                <div>
                <div className="flex flex-col items-center mb-4">
                  <div
                    className="text-5xl font-bold mb-3"
                    style={{ color: getSentimentColor(item.sentiment) }}
                  >
                    {item.sentiment}
                  </div>
                  <div className="h-3 w-full max-w-md bg-gray-200 rounded-full overflow-hidden mb-2">
                    <div 
                      className="h-full"
                      style={{ 
                        width: `${item.sentiment}%`,
                        backgroundColor: getSentimentColor(item.sentiment)
                      }}
                    ></div>
                  </div>
                  <div className="text-sm text-[#97979B]">
                    {new Date(item.$createdAt).toLocaleString('pl-PL', {
                      year: 'numeric',
                      month: 'long',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                      timeZone: 'Europe/Warsaw'
                    })}
                  </div>
                </div>
                
                {/* Historical sentiment comparison */}
                <div className="mt-4 flex flex-col gap-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="text-[#97979B]">Dzień wcześniej:</span>
                    {comparisons.yesterdaySentiment !== null ? (
                      <>
                        <span 
                          className="font-bold"
                          style={{ color: "#97979B" }}
                        >
                          {comparisons.yesterdaySentiment}
                        </span>
                      </>
                    ) : (
                      <span className="text-[#97979B]">-</span>
                    )}
                  </div>
                </div>
                
                <div className="space-y-4 mt-6">
                  <div id="analiza-sentymentu">
                    <h3 className="text-lg font-bold text-[#2D2D31] mb-1">
                      <a href="#analiza-sentymentu" className="hover:underline">Analiza sentymentu</a>
                    </h3>
                    <p className="text-[#2D2D31] font-medium">{item.summary}</p>
                  </div>

                  {item.mostDiscussed && item.mostDiscussed.length > 0 && (
                    <div className="mt-6" id="najczesciej-omawiane">
                      <h3 className="text-lg font-bold text-[#FF0000] mb-1">
                        <a href="#najczesciej-omawiane" className="hover:underline">Najczęściej omawiane</a>
                      </h3>
                      <div className="space-y-1">
                        {item.mostDiscussed.map((topic, index) => (
                          <div key={index} className="flex items-start gap-2">
                            <span className="text-[#2D2D31]">🔥</span>
                            <div className="flex-1">
                              <a href={topic.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline hover:text-blue-800 font-medium">{topic.asset}</a>
                              <span className="text-[#2D2D31] font-medium">: {topic.reasoning}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  
                  {item.topQuotes && item.topQuotes.length > 0 && (
                    <div className="mt-6" id="topowi-analitycy">
                      <h3 className="text-lg font-bold text-[#0047AB] mb-1">
                        <a href="#topowi-analitycy" className="hover:underline">Topowi analitycy</a>
                      </h3>
                      <div className="space-y-1">
                        {item.topQuotes.map((user, index) => (
                          <div key={index} className="flex items-start gap-2">
                            <span className="text-[#2D2D31]">👤</span>
                            <div className="flex-1">
                              <span className="text-[#2D2D31] font-medium">{user.username}</span>
                              <span className="text-[#2D2D31] font-medium ml-1">({user.sentiment}): </span>
                              <a href={user.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline hover:text-blue-800 italic">&ldquo;{user.quote}&rdquo;</a>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {item.tomekAnalysis && (() => {
                    const tomek = JSON.parse(item.tomekAnalysis);
                    const text = tomek.analysis;
                    return text ? (
                      <div className="mt-6" id="tomekindicator">
                        <h3 className="text-lg font-bold text-[#808080] mb-1">
                          <a href="#tomekindicator" className="hover:underline">Tomkowe Kreski</a>
                        </h3>
                        <p className="text-[#2D2D31] font-medium text-sm">
                          {text}
                          {tomek.videoUrl && (
                            <span className="text-[#97979B] ml-1">
                              (<a href={tomek.videoUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline hover:text-blue-800">
                                {tomek.videoTitle ?? 'film'}
                              </a>)
                            </span>
                          )}
                        </p>
                      </div>
                    ) : null;
                  })()}

                  {/* Statistics Section */}
                  {(item.followers !== null && item.followers !== undefined) || (item.entriesLast24h !== null && item.entriesLast24h !== undefined) || (item.uniqueUsersLast24h !== null && item.uniqueUsersLast24h !== undefined) || item.mostEntriesLast24h || item.mostCommentsLast24h || item.mostCombinedLast24h ? (
                    <div className="mt-6" id="statystyki">
                      <h3 className="text-lg font-bold text-[#CD7F32] mb-3">
                        <a href="#statystyki" className="hover:underline">Statystyki tagu</a>
                      </h3>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        {item.followers !== null && item.followers !== undefined && (
                          <div className="bg-gray-50 p-4 rounded-lg">
                            <div className="text-sm text-[#97979B] mb-1">Obserwujący</div>
                            <div className="text-2xl font-bold text-[#2D2D31]">{item.followers.toLocaleString('pl-PL')}</div>
                            {comparisons.weekAgoFollowers !== null && (
                              <div className="text-sm mt-2">
                                <span className="text-[#97979B]">Tydzień wcześniej: </span>
                                <span className="font-semibold text-[#2D2D31]">{comparisons.weekAgoFollowers.toLocaleString('pl-PL')}</span>
                                {item.followers !== comparisons.weekAgoFollowers && (
                                  <span className={`ml-1 font-semibold ${item.followers > comparisons.weekAgoFollowers ? 'text-[#008000]' : 'text-[#b91c1c]'}`}>
                                    ({item.followers > comparisons.weekAgoFollowers ? '+' : '-'}{Math.abs(item.followers - comparisons.weekAgoFollowers).toLocaleString('pl-PL')})
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        {item.entriesLast24h !== null && item.entriesLast24h !== undefined && (
                          <div className="bg-gray-50 p-4 rounded-lg">
                            <div className="text-sm text-[#97979B] mb-1">Wpisy (ostatnie 24h)</div>
                            <div className="text-2xl font-bold text-[#2D2D31]">{item.entriesLast24h.toLocaleString('pl-PL')}</div>
                            {comparisons.yesterdayEntries !== null && (
                              <div className="text-sm mt-2">
                                <span className="text-[#97979B]">Dzień wcześniej: </span>
                                <span className="font-semibold text-[#2D2D31]">{comparisons.yesterdayEntries.toLocaleString('pl-PL')}</span>
                                {item.entriesLast24h !== comparisons.yesterdayEntries && (
                                  <span className={`ml-1 font-semibold ${item.entriesLast24h > comparisons.yesterdayEntries ? 'text-[#008000]' : 'text-[#b91c1c]'}`}>
                                    ({((item.entriesLast24h - comparisons.yesterdayEntries) / comparisons.yesterdayEntries * 100) >= 0 ? '+' : ''}{Math.round((item.entriesLast24h - comparisons.yesterdayEntries) / comparisons.yesterdayEntries * 100)}%)
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        {item.uniqueUsersLast24h !== null && item.uniqueUsersLast24h !== undefined && (
                          <div className="bg-gray-50 p-4 rounded-lg">
                            <div className="text-sm text-[#97979B] mb-1">Aktywni użytkownicy (ostatnie 24h)</div>
                            <div className="text-2xl font-bold text-[#2D2D31]">{item.uniqueUsersLast24h.toLocaleString('pl-PL')}</div>
                            {comparisons.yesterdayUsers !== null && (
                              <div className="text-sm mt-2">
                                <span className="text-[#97979B]">Dzień wcześniej: </span>
                                <span className="font-semibold text-[#2D2D31]">{comparisons.yesterdayUsers.toLocaleString('pl-PL')}</span>
                                {item.uniqueUsersLast24h !== comparisons.yesterdayUsers && (
                                  <span className={`ml-1 font-semibold ${item.uniqueUsersLast24h > comparisons.yesterdayUsers ? 'text-[#008000]' : 'text-[#b91c1c]'}`}>
                                    ({((item.uniqueUsersLast24h - comparisons.yesterdayUsers) / comparisons.yesterdayUsers * 100) >= 0 ? '+' : ''}{Math.round((item.uniqueUsersLast24h - comparisons.yesterdayUsers) / comparisons.yesterdayUsers * 100)}%)
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        {(item.mostEntriesLast24h || item.mostCommentsLast24h || item.mostCombinedLast24h) && (
                          <div className="bg-gray-50 p-4 rounded-lg md:col-span-3">
                            <div className="text-sm text-[#97979B] mb-3">Najaktywniejsi użytkownicy (ostatnie 24h)</div>
                            <div className="flex flex-col md:flex-row md:justify-between items-start gap-3 md:gap-0">
                              {item.mostCombinedLast24h && (
                                <div className="text-sm flex-1">
                                  <div className="text-[#97979B] mb-1">Najaktywniejszy ogółem:</div>
                                  <div className="font-semibold text-[#2D2D31] break-words">
                                    {item.mostCombinedLast24h.username} ({item.mostCombinedLast24h.count})
                                  </div>
                                </div>
                              )}
                              {item.mostEntriesLast24h && (
                                <div className="text-sm flex-1 md:text-center">
                                  <div className="text-[#97979B] mb-1">Najwięcej wpisów:</div>
                                  <div className="font-semibold text-[#2D2D31] break-words">
                                    {item.mostEntriesLast24h.username} ({item.mostEntriesLast24h.count})
                                  </div>
                                </div>
                              )}
                              {item.mostCommentsLast24h && (
                                <div className="text-sm flex-1 md:text-right">
                                  <div className="text-[#97979B] mb-1">Najwięcej komentarzy:</div>
                                  <div className="font-semibold text-[#2D2D31] break-words">
                                    {item.mostCommentsLast24h.username} ({item.mostCommentsLast24h.count})
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}

                </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      )}

      {/* Charts Page */}
      {currentPage === 'charts' && (
        <section className="mt-2 w-full max-w-4xl">
          {loadingSentiment ? (
            <div className="flex justify-center items-center p-8">
              <div role="status">
                <svg aria-hidden="true" className="h-8 w-8 animate-spin fill-[#FD366E] text-gray-200" viewBox="0 0 100 101" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M100 50.5908C100 78.2051 77.6142 100.591 50 100.591C22.3858 100.591 0 78.2051 0 50.5908C0 22.9766 22.3858 0.59082 50 0.59082C77.6142 0.59082 100 22.9766 100 50.5908ZM9.08144 50.5908C9.08144 73.1895 27.4013 91.5094 50 91.5094C72.5987 91.5094 90.9186 73.1895 90.9186 50.5908C90.9186 27.9921 72.5987 9.67226 50 9.67226C27.4013 9.67226 9.08144 27.9921 9.08144 50.5908Z" fill="currentColor"/>
                  <path d="M93.9676 39.0409C96.393 38.4038 97.8624 35.9116 97.0079 33.5539C95.2932 28.8227 92.871 24.3692 89.8167 20.348C85.8452 15.1192 80.8826 10.7238 75.2124 7.41289C69.5422 4.10194 63.2754 1.94025 56.7698 1.05124C51.7666 0.367541 46.6976 0.446843 41.7345 1.27873C39.2613 1.69328 37.813 4.19778 38.4501 6.62326C39.0873 9.04874 41.5694 10.4717 44.0505 10.1071C47.8511 9.54855 51.7191 9.52689 55.5402 10.0491C60.8642 10.7766 65.9928 12.5457 70.6331 15.2552C75.2735 17.9648 79.3347 21.5619 82.5849 25.841C84.9175 28.9121 86.7997 32.2913 88.1811 35.8758C89.083 38.2158 91.5421 39.6781 93.9676 39.0409Z" fill="currentFill"/>
                </svg>
                <span className="sr-only">Ładowanie wykresów...</span>
              </div>
            </div>
          ) : (chartData.sentiment.length === 0 && chartData.entries.length === 0 && chartData.followers.length === 0 && chartData.activeUsers.length === 0) ? (
            <div className="text-center p-8 border border-[#EDEDF0] rounded-md bg-white">
              <p className="text-[#97979B]">Brak dostępnych danych do wyświetlenia</p>
            </div>
          ) : (
            <div className="space-y-6">
              {chartData.sentiment.length > 0 && (
                <div>
                  <h4 className="text-base font-semibold text-[#2D2D31] mb-2">Krach & Śmieciuch Index</h4>
                  <SentimentLineChartWithLegend data={chartData.sentiment} />
                </div>
              )}
              {/* {rawSentimentData.length > 0 && (
                <div>
                  <h4 className="text-base font-semibold text-[#2D2D31] mb-2">Krach & Śmieciuch Index (wykres świecowy)</h4>
                  <SentimentCandleChart data={rawSentimentData} />
                </div>
              )} */}
              {chartData.entries.length > 0 && (
                <div>
                  <h4 className="text-base font-semibold text-[#2D2D31] mb-2">Liczba wpisów na tagu #gielda</h4>
                  <EntriesChart data={chartData.entries} />
                </div>
              )}
              {chartData.activeUsers.length > 0 && (
                <div>
                  <h4 className="text-base font-semibold text-[#2D2D31] mb-2">Liczba aktywnych użytkowników na tagu #gielda</h4>
                  <ActiveUsersChart data={chartData.activeUsers} />
                </div>
              )}
              {chartData.followers.length > 0 && (
                <div>
                  <h4 className="text-base font-semibold text-[#2D2D31] mb-2">Liczba obserwujących tag #gielda</h4>
                  <FollowersChart data={chartData.followers} />
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Earnings Page */}
      {currentPage === 'earnings' && <EarningsPage />}

      {/* Answers Page */}
      {currentPage === 'answers' && (
        <section className="mt-2 w-full max-w-4xl">
          {loadingReplies ? (
            <div className="flex justify-center items-center p-8">
              <div role="status">
                <svg aria-hidden="true" className="h-8 w-8 animate-spin fill-[#FD366E] text-gray-200" viewBox="0 0 100 101" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M100 50.5908C100 78.2051 77.6142 100.591 50 100.591C22.3858 100.591 0 78.2051 0 50.5908C0 22.9766 22.3858 0.59082 50 0.59082C77.6142 0.59082 100 22.9766 100 50.5908ZM9.08144 50.5908C9.08144 73.1895 27.4013 91.5094 50 91.5094C72.5987 91.5094 90.9186 73.1895 90.9186 50.5908C90.9186 27.9921 72.5987 9.67226 50 9.67226C27.4013 9.67226 9.08144 27.9921 9.08144 50.5908Z" fill="currentColor"/>
                  <path d="M93.9676 39.0409C96.393 38.4038 97.8624 35.9116 97.0079 33.5539C95.2932 28.8227 92.871 24.3692 89.8167 20.348C85.8452 15.1192 80.8826 10.7238 75.2124 7.41289C69.5422 4.10194 63.2754 1.94025 56.7698 1.05124C51.7666 0.367541 46.6976 0.446843 41.7345 1.27873C39.2613 1.69328 37.813 4.19778 38.4501 6.62326C39.0873 9.04874 41.5694 10.4717 44.0505 10.1071C47.8511 9.54855 51.7191 9.52689 55.5402 10.0491C60.8642 10.7766 65.9928 12.5457 70.6331 15.2552C75.2735 17.9648 79.3347 21.5619 82.5849 25.841C84.9175 28.9121 86.7997 32.2913 88.1811 35.8758C89.083 38.2158 91.5421 39.6781 93.9676 39.0409Z" fill="currentFill"/>
                </svg>
                <span className="sr-only">Ładowanie odpowiedzi...</span>
              </div>
            </div>
          ) : replies.length === 0 ? (
            <div className="text-center p-8 border border-[#EDEDF0] rounded-md bg-white">
              <p className="text-[#97979B]">Brak dostępnych odpowiedzi</p>
            </div>
          ) : (
            <div className="space-y-3">
              {replies.map((reply) => (
                <div key={reply.$id} className="flex items-start gap-2 p-3 bg-gray-50 rounded">
                  <span className="text-[#2D2D31] mt-0.5">💬</span>
                  <div className="flex-1">
                    <div className="text-sm text-[#97979B] mb-1">
                      {reply.username}: <a href={reply.postUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline hover:text-blue-800">{reply.question}</a>
                    </div>
                    <div className="text-[#2D2D31] font-medium text-sm">
                      {reply.reply}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    <footer className="mb-2 md:mb-5 mt-8 border-t border-gray-200 py-6 w-full max-w-4xl">
      <div className="bg-amber-50 border border-amber-200 rounded-lg px-2 sm:px-3 py-4 text-center">
        <p className="text-[#2D2D31] font-medium whitespace-normal text-[clamp(10px,2.6vw,14px)] tracking-tight leading-snug sm:leading-relaxed">
          <span className="block sm:inline">☕ Jeżeli chciałbyś wesprzeć autora, możesz to zrobić tutaj:{' '}</span>
          <span className="block sm:inline">
            <a href="https://buycoffee.to/jacas" target="_blank" rel="noopener noreferrer" className="text-amber-600 font-medium underline hover:text-amber-800">
              buycoffee.to/jacas
            </a>
            . Wszystkie wpłaty zostaną przekazane na śmieciuchy.
          </span>
        </p>
      </div>
    </footer>
    </main>
  );
}

export default App;
